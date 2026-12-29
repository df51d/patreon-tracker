const std = @import("std");
const dusty = @import("dusty");

pub const default_limit = 10;
pub const max_limit = 100;

const user_agent =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " ++
    "(KHTML, like Gecko) Chrome/130.0 Safari/537.36";

pub const PostsResponse = struct {
    data: []const Post,

    pub const Post = struct {
        id: ?[]const u8 = null,
        attributes: Attributes,

        const Attributes = struct {
            title: ?[]const u8 = null,
            content: ?[]const u8 = null,
            published_at: ?[]const u8 = null,
            url: ?[]const u8 = null,
            post_type: ?[]const u8 = null,
            is_paid: bool = false,
            current_user_can_view: ?bool = null,
            image: ?Image = null,
        };

        const Image = struct {
            thumb_url: ?[]const u8 = null,
            url: ?[]const u8 = null,

            pub fn previewUrl(self: Image) ?[]const u8 {
                if (self.thumb_url) |thumb| {
                    if (thumb.len > 0) return thumb;
                }
                return self.url;
            }
        };
    };
};

pub const Feed = struct {
    user_id: ?[]const u8,
    campaign_id: []const u8,
    posts: std.json.Parsed(PostsResponse),

    pub fn deinit(self: Feed) void {
        self.posts.deinit();
    }
};

pub fn fetchPosts(arena: std.mem.Allocator, io: std.Io, creator_url: []const u8, limit: u16) !Feed {
    const profile_html = try fetchAlloc(arena, io, creator_url);
    const campaign_id = try extractCampaignId(profile_html);

    const posts_url = try std.fmt.allocPrint(
        arena,
        "https://www.patreon.com/api/campaigns/{s}/posts" ++
            "?fields%5Bpost%5D=title%2Ccontent%2Cpublished_at%2Curl%2Cpost_type%2Cis_paid%2Ccurrent_user_can_view%2Cimage" ++
            "&page%5Bcount%5D={d}&sort=-published_at" ++
            "&filter%5Bis_by_creator%5D=true&filter%5Bcontains_exclusive_posts%5D=true",
        .{ campaign_id, limit },
    );

    const posts_json = try fetchAlloc(arena, io, posts_url);
    const parsed = try std.json.parseFromSlice(PostsResponse, arena, posts_json, .{
        .ignore_unknown_fields = true,
    });
    return .{ .user_id = extractUserId(profile_html), .campaign_id = campaign_id, .posts = parsed };
}

pub fn parseLimit(value: []const u8) !u16 {
    const limit = try std.fmt.parseInt(u16, value, 10);
    if (limit == 0 or limit > max_limit) return error.InvalidArguments;
    return limit;
}

pub fn normalizeCreatorUrl(arena: std.mem.Allocator, creator: []const u8) ![]const u8 {
    const trimmed = std.mem.trimEnd(u8, creator, "/");
    if (trimmed.len == 0) return error.InvalidArguments;

    if (std.mem.startsWith(u8, trimmed, "http://") or
        std.mem.startsWith(u8, trimmed, "https://"))
    {
        return trimmed;
    }

    if (std.mem.indexOf(u8, trimmed, "patreon.com") != null) {
        return std.fmt.allocPrint(arena, "https://{s}", .{trimmed});
    }

    return std.fmt.allocPrint(arena, "https://www.patreon.com/{s}", .{trimmed});
}

fn fetchAlloc(allocator: std.mem.Allocator, io: std.Io, url: []const u8) ![]u8 {
    var client = dusty.Client.init(allocator, io, .{ .user_agent = user_agent });
    defer client.deinit();

    var response = try client.fetch(url, .{});
    defer response.deinit();

    if (response.status() != .ok) {
        std.debug.print("Patreon returned HTTP {d} for {s}\n", .{
            @backingInt(response.status()),
            url,
        });
        return error.HttpRequestFailed;
    }

    const body = (try response.body()) orelse return error.EmptyResponse;
    return try allocator.dupe(u8, body);
}

pub fn lookupUserId(arena: std.mem.Allocator, io: std.Io, creator_url: []const u8) !?[]const u8 {
    return extractUserId(try fetchAlloc(arena, io, creator_url));
}

fn extractUserId(html: []const u8) ?[]const u8 {
    // Patreon embeds the campaign relationship as JSON or escaped JSON.
    for ([_][]const u8{ "\"creator\":{\"data\":{\"id\":\"", "\\\"creator\\\":{\\\"data\\\":{\\\"id\\\":\\\"" }) |marker| {
        const index = std.mem.find(u8, html, marker) orelse continue;
        const start = index + marker.len;
        var end = start;
        while (end < html.len and std.ascii.isDigit(html[end])) end += 1;
        if (end > start and end < html.len and (html[end] == '"' or html[end] == '\\')) return html[start..end];
    }
    return null;
}

test "creator user ID is distinct from campaign ID" {
    try std.testing.expectEqualStrings("23", extractUserId(
        \\{"campaign":{"data":{"id":"12","relationships":{"creator":{"data":{"id":"23","type":"user"}}}}}}
    ).?);
    try std.testing.expectEqualStrings("45", extractUserId(
        \\{\"creator\":{\"data\":{\"id\":\"45\"}}}
    ).?);
    try std.testing.expect(extractUserId("{\"campaign\":{\"data\":{\"id\":\"12\"}}}") == null);
}

fn extractCampaignId(html: []const u8) ![]const u8 {
    const marker = "\"campaign\":{\"data\":{\"id\":\"";
    if (std.mem.indexOf(u8, html, marker)) |start_marker| {
        const start = start_marker + marker.len;
        const end = std.mem.indexOfScalarPos(u8, html, start, '"') orelse
            return error.CampaignNotFound;
        if (end > start) return html[start..end];
    }

    const api_marker = "/api/campaigns/";
    if (std.mem.indexOf(u8, html, api_marker)) |start_marker| {
        var end = start_marker + api_marker.len;
        while (end < html.len and std.ascii.isDigit(html[end])) : (end += 1) {}
        if (end > start_marker + api_marker.len) return html[start_marker + api_marker.len .. end];
    }

    return error.CampaignNotFound;
}

pub fn writePreview(writer: *std.Io.Writer, html: []const u8, max_chars: usize) !void {
    var in_tag = false;
    var written: usize = 0;
    var last_was_space = true;

    var codepoints = (try std.unicode.Utf8View.init(html)).iterator();
    while (codepoints.nextCodepointSlice()) |bytes| {
        const c = bytes[0];
        if (in_tag) {
            if (c == '>') in_tag = false;
            continue;
        }

        if (c == '<') {
            in_tag = true;
            continue;
        }

        if (std.ascii.isWhitespace(c)) {
            if (written != 0 and written < max_chars and !last_was_space) {
                try writer.writeByte(' ');
                written += 1;
                last_was_space = true;
            }
            continue;
        }

        if (written + bytes.len > max_chars) {
            try writer.writeAll("...");
            return;
        }

        try writer.writeAll(bytes);
        written += bytes.len;
        last_was_space = false;
    }
}

test "extract campaign id from bootstrap json" {
    const html =
        \\<script>{"campaign":{"data":{"id":"1160487","type":"campaign"}}}</script>
    ;
    try std.testing.expectEqualStrings("1160487", try extractCampaignId(html));
}

test "extract campaign id from api link" {
    try std.testing.expectEqualStrings(
        "1160487",
        try extractCampaignId("https://www.patreon.com/api/campaigns/1160487/posts"),
    );
}

test "normalize creator url" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    try std.testing.expectEqualStrings(
        "https://www.patreon.com/LMreactions",
        try normalizeCreatorUrl(arena, "LMreactions"),
    );
    try std.testing.expectEqualStrings(
        "https://www.patreon.com/LMreactions",
        try normalizeCreatorUrl(arena, "https://www.patreon.com/LMreactions/"),
    );
}

test "strip html in preview" {
    var buffer: [256]u8 = undefined;
    var writer = std.Io.Writer.fixed(&buffer);
    try writePreview(&writer, "<p>Hello <b>world</b> &amp; friends</p>", 100);
    try std.testing.expectEqualStrings("Hello world &amp; friends", writer.buffered());
}

test "truncated preview keeps UTF-8 characters intact" {
    var buffer: [6]u8 = undefined;
    var writer = std.Io.Writer.fixed(&buffer);
    try writePreview(&writer, "Hi 🦊", 3);
    try std.testing.expectEqualStrings("Hi ...", writer.buffered());
}
