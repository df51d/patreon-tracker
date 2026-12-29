const std = @import("std");
const dusty = @import("dusty");
const patreon = @import("patreon.zig");

pub const default_port = 8080;

const Context = struct {
    data: std.Io.Dir,
    host: []const u8,
    localhost: []const u8,

    fn allowed(ctx: *const Context, req: *const dusty.Request) bool {
        const host = req.headers.get("Host") orelse return false;
        return std.mem.eql(u8, host, ctx.host) or std.ascii.eqlIgnoreCase(host, ctx.localhost);
    }
};

pub fn serve(allocator: std.mem.Allocator, io: std.Io, out: *std.Io.Writer, port: u16, env: *const std.process.Environ.Map) !void {
    const base = env.get("XDG_DATA_HOME") orelse "";
    const path = if (std.fs.path.isAbsolute(base))
        try std.fmt.allocPrint(allocator, "{s}/kemono", .{base})
    else
        try std.fmt.allocPrint(allocator, "{s}/.local/share/kemono", .{env.get("HOME") orelse return error.MissingHome});
    defer allocator.free(path);
    const data = try std.Io.Dir.cwd().createDirPathOpen(io, path, .{});
    defer data.close(io);
    var host_buffer: [24]u8 = undefined;
    var localhost_buffer: [24]u8 = undefined;
    var ctx: Context = .{
        .data = data,
        .host = try std.fmt.bufPrint(&host_buffer, "127.0.0.1:{d}", .{port}),
        .localhost = try std.fmt.bufPrint(&localhost_buffer, "localhost:{d}", .{port}),
    };
    var server = dusty.Server(Context).init(allocator, io, .{
        .listeners = &.{.{
            .address = .{ .ip = .{ .ip4 = .loopback(port) } },
            .acceptors = 1,
            .reuse_address = false,
        }},
    }, &ctx);
    defer server.deinit();

    server.router.get("/", asset("ui/index.html", "text/html; charset=utf-8"));
    server.router.get("/dashboard.css", asset("ui/dashboard.css", "text/css; charset=utf-8"));
    server.router.get("/dashboard.js", asset("ui/dashboard.js", "application/javascript; charset=utf-8"));
    server.router.get("/creator-ribbon.webp", asset("ui/creator-ribbon.webp", "image/webp"));
    server.router.get("/relay-station.webp", asset("ui/relay-station.webp", "image/webp"));
    server.router.get("/barlow-condensed-700.woff2", asset("ui/barlow-condensed-700.woff2", "font/woff2"));
    server.router.get("/api/posts", posts);
    server.router.get("/pawchive", pawchive);
    server.router.get("/api/creators", creators);
    server.router.post("/api/creators", creators);

    try out.print("Open Kemono at http://{s}\n", .{ctx.host});
    try out.flush();
    try server.run();
}

fn asset(comptime path: []const u8, comptime mime: []const u8) fn (*Context, *dusty.Request, *dusty.Response) anyerror!void {
    return struct {
        fn handle(ctx: *Context, req: *dusty.Request, res: *dusty.Response) !void {
            if (!ctx.allowed(req)) {
                res.status = .forbidden;
                return;
            }
            try res.header("Content-Type", mime);
            try res.header("X-Content-Type-Options", "nosniff");
            try res.header("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; " ++
                "img-src 'self' https://www.patreon.com https://patreon.com https://*.patreonusercontent.com https://image.mux.com");
            res.body = @embedFile(path);
        }
    }.handle;
}

const FeedPost = struct {
    id: ?[]const u8,
    title: ?[]const u8,
    published_at: ?[]const u8,
    url: ?[]const u8,
    post_type: ?[]const u8,
    is_paid: bool,
    locked: bool,
    preview: []const u8,
    image_url: ?[]const u8,
};

fn posts(ctx: *Context, req: *dusty.Request, res: *dusty.Response) !void {
    try res.header("Cache-Control", "no-store");
    if (!ctx.allowed(req) or std.mem.eql(u8, req.headers.get("Sec-Fetch-Site") orelse "", "cross-site")) {
        res.status = .forbidden;
        return res.json(.{ .message = "Open Kemono from its local address." }, .{});
    }

    const creator = req.query.get("creator") orelse "";
    const creator_url = creatorPage(req.arena, creator) catch |err| switch (err) {
        error.InvalidCreator => {
            res.status = .bad_request;
            return res.json(.{ .message = "Enter a Patreon username or a Patreon profile link." }, .{});
        },
        else => return err,
    };

    const limit = if (req.query.get("limit")) |value| patreon.parseLimit(value) catch {
        res.status = .bad_request;
        return res.json(.{ .message = "Choose a post limit from 1 to 100." }, .{});
    } else patreon.default_limit;

    const result = patreon.fetchPosts(req.arena, req.io, creator_url, limit) catch |err| {
        if (err == error.Canceled or err == error.OutOfMemory) return err;
        res.status = .bad_gateway;
        const message = switch (err) {
            error.CampaignNotFound => "No Patreon campaign was found. Check the creator’s name or profile link.",
            error.HttpRequestFailed => "Patreon couldn’t load this feed. Check the profile link or try again.",
            else => "Couldn’t load posts from Patreon. Try again in a moment.",
        };
        return res.json(.{ .message = message }, .{});
    };
    defer result.deinit();

    const posts_data = result.posts.value.data;
    const feed = try req.arena.alloc(FeedPost, posts_data.len);
    for (feed, posts_data) |*item, post| {
        const attrs = post.attributes;
        var preview_buffer: [323]u8 = undefined;
        var preview = std.Io.Writer.fixed(&preview_buffer);
        if (attrs.content) |html| try patreon.writePreview(&preview, html, 320);

        item.* = .{
            .id = post.id,
            .title = attrs.title,
            .published_at = attrs.published_at,
            .url = attrs.url,
            .post_type = attrs.post_type,
            .is_paid = attrs.is_paid,
            .locked = !(attrs.current_user_can_view orelse true),
            .preview = try req.arena.dupe(u8, std.mem.trimEnd(u8, preview.buffered(), " ")),
            .image_url = if (attrs.image) |image| image.previewUrl() else null,
        };
    }

    try res.json(.{ .creator_url = creator_url, .user_id = result.user_id, .campaign_id = result.campaign_id, .posts = feed }, .{});
}

// Older cached feeds and saved creators may have only a profile URL.
fn pawchive(ctx: *Context, req: *dusty.Request, res: *dusty.Response) !void {
    try res.header("Cache-Control", "no-store");
    try res.header("Referrer-Policy", "no-referrer");
    if (!ctx.allowed(req) or std.mem.eql(u8, req.headers.get("Sec-Fetch-Site") orelse "", "cross-site")) {
        res.status = .forbidden;
        return;
    }
    const creator = creatorPage(req.arena, req.query.get("creator") orelse "") catch {
        res.status = .bad_request;
        return;
    };
    const post = req.query.get("post") orelse "";
    for (post) |c| {
        if (!std.ascii.isDigit(c)) {
            res.status = .bad_request;
            return;
        }
    }
    const id = (patreon.lookupUserId(req.arena, req.io, creator) catch null) orelse {
        res.status = .bad_gateway;
        try res.header("Content-Type", "text/plain; charset=utf-8");
        res.body = "Couldn’t find this creator’s Patreon user ID. Refresh the feed and try again.";
        return;
    };
    const location = try std.fmt.allocPrint(req.arena, "https://pawchive.pw/patreon/user/{s}{s}{s}", .{ id, if (post.len > 0) "/post/" else "", post });
    res.status = .found;
    try res.header("Location", location);
}

fn creatorPage(arena: std.mem.Allocator, input: []const u8) ![]const u8 {
    const origin = "https://www.patreon.com";
    const creator = std.mem.trim(u8, input, " \t\r\n");
    if (creator.len == 0 or creator.len > 512) return error.InvalidCreator;

    const has_scheme = std.mem.find(u8, creator, "://") != null;
    const is_link = has_scheme or std.ascii.startsWithIgnoreCase(creator, "patreon.com/") or
        std.ascii.startsWithIgnoreCase(creator, "www.patreon.com/");
    if (!is_link) {
        const handle = if (creator[0] == '@') creator[1..] else creator;
        if (!validHandle(handle)) return error.InvalidCreator;
        return std.fmt.allocPrint(arena, origin ++ "/{s}", .{handle});
    }

    const url = if (has_scheme) creator else try std.fmt.allocPrint(arena, "https://{s}", .{creator});
    const uri = std.Uri.parse(url) catch return error.InvalidCreator;
    if (!std.ascii.eqlIgnoreCase(uri.scheme, "https") and
        !std.ascii.eqlIgnoreCase(uri.scheme, "http")) return error.InvalidCreator;
    if (uri.user != null or uri.password != null or uri.port != null) return error.InvalidCreator;

    const host = (uri.host orelse return error.InvalidCreator).percent_encoded;
    if (!std.ascii.eqlIgnoreCase(host, "patreon.com") and
        !std.ascii.eqlIgnoreCase(host, "www.patreon.com")) return error.InvalidCreator;

    var path = std.mem.trimEnd(u8, uri.path.percent_encoded, "/");
    if (std.mem.eql(u8, path, "/user")) {
        var query = std.mem.splitScalar(u8, (uri.query orelse return error.InvalidCreator).percent_encoded, '&');
        while (query.next()) |pair| {
            if (!std.mem.startsWith(u8, pair, "u=")) continue;
            const id = pair["u=".len..];
            if (id.len == 0) return error.InvalidCreator;
            for (id) |digit| {
                if (!std.ascii.isDigit(digit)) return error.InvalidCreator;
            }
            return std.fmt.allocPrint(arena, origin ++ "/user?u={s}", .{id});
        }
        return error.InvalidCreator;
    }

    if (std.mem.endsWith(u8, path, "/posts")) path = path[0 .. path.len - "/posts".len];
    const prefix = if (std.mem.startsWith(u8, path, "/c/")) "/c/" else "/";
    if (!std.mem.startsWith(u8, path, prefix) or !validHandle(path[prefix.len..])) return error.InvalidCreator;
    return std.fmt.allocPrint(arena, origin ++ "{s}", .{path});
}

fn validHandle(handle: []const u8) bool {
    if (handle.len == 0 or std.mem.eql(u8, handle, ".") or std.mem.eql(u8, handle, "..")) return false;
    for (handle) |c| {
        if (!std.ascii.isAlphanumeric(c) and c != '_' and c != '-' and c != '.') return false;
    }
    return true;
}

test "creator lookup constructs Patreon profile URLs" {
    var state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer state.deinit();
    const arena = state.allocator();
    try std.testing.expectEqualStrings("https://www.patreon.com/LMreactions", try creatorPage(arena, " @LMreactions "));
    try std.testing.expectEqualStrings("https://www.patreon.com/c/LMreactions", try creatorPage(arena, "patreon.com/c/LMreactions/posts?utm_source=share"));
    try std.testing.expectEqualStrings("https://www.patreon.com/user?u=123", try creatorPage(arena, "https://patreon.com/user?u=123&utm_source=share"));
    try std.testing.expectError(error.InvalidCreator, creatorPage(arena, "https://example.com/LMreactions"));
    try std.testing.expectError(error.InvalidCreator, creatorPage(arena, "https://www.patreon.com/c/../posts"));
}

const Favorite = struct {
    id: []const u8,
    name: []const u8,
    url: []const u8,
    limit: []const u8,
    colorIndex: usize,
};
const Search = struct { creator: []const u8, url: []const u8, limit: []const u8 };
const Creators = struct {
    favorites: []const Favorite,
    recent: []const Search,

    fn add(self: *Creators, arena: std.mem.Allocator, entries: []const Favorite) !void {
        var list: std.ArrayList(Favorite) = .empty;
        try list.appendSlice(arena, self.favorites);
        var ids: std.StringHashMapUnmanaged(void) = .empty;
        var colors: std.AutoHashMapUnmanaged(usize, void) = .empty;
        for (self.favorites) |item| {
            try ids.put(arena, item.id, {});
            try colors.put(arena, item.colorIndex, {});
        }
        var free: usize = 0;
        for (entries) |entry| {
            if ((try ids.getOrPut(arena, entry.id)).found_existing) continue;
            var copy = entry;
            if (colors.contains(copy.colorIndex)) {
                while (colors.contains(free)) free += 1;
                copy.colorIndex = free;
            }
            try colors.put(arena, copy.colorIndex, {});
            try list.append(arena, copy);
        }
        self.favorites = list.items;
    }

    fn apply(self: *Creators, arena: std.mem.Allocator, change: Change) !void {
        switch (change) {
            .add => |entry| try self.add(arena, &.{entry}),
            .remove => |id| {
                var kept: std.ArrayList(Favorite) = .empty;
                for (self.favorites) |item| {
                    if (!std.mem.eql(u8, item.id, id)) try kept.append(arena, item);
                }
                self.favorites = kept.items;
            },
            .visit => |entry| {
                var recent: std.ArrayList(Search) = .empty;
                try recent.append(arena, entry);
                for (self.recent) |item| {
                    if (recent.items.len == 12) break;
                    if (!std.ascii.eqlIgnoreCase(item.url, entry.url)) try recent.append(arena, item);
                }
                self.recent = recent.items;
            },
            .clear => self.recent = &.{},
            .migrate => |old| {
                try self.add(arena, old.favorites);
                outer: for (old.recent) |entry| {
                    if (self.recent.len >= 12) break;
                    for (self.recent) |item| {
                        if (std.ascii.eqlIgnoreCase(item.url, entry.url)) continue :outer;
                    }
                    self.recent = try std.mem.concat(arena, Search, &.{ self.recent, &.{entry} });
                }
            },
        }
    }
};
const Change = union(enum) { add: Favorite, remove: []const u8, visit: Search, clear: bool, migrate: Creators };

fn creators(ctx: *Context, req: *dusty.Request, res: *dusty.Response) !void {
    try res.header("Cache-Control", "no-store");
    if (!ctx.allowed(req) or !std.mem.eql(u8, req.headers.get("X-Kemono") orelse "", "1")) {
        res.status = .forbidden;
        return;
    }
    const change = if (req.method == .post) (req.json(Change) catch null) orelse {
        res.status = .bad_request;
        return;
    } else null;
    const dir = ctx.data;
    const io = req.io;
    // Serialize read-modify-write even across servers on different ports.
    const lock = try dir.createFile(io, "creators.lock", .{ .truncate = false, .lock = .exclusive });
    defer lock.close(io);
    const name = "creators.json";
    const bytes = dir.readFileAlloc(io, name, req.arena, .limited(16 * 1024 * 1024)) catch |err| switch (err) {
        error.FileNotFound => null,
        else => return err,
    };
    var state: Creators = if (bytes) |json|
        try std.json.parseFromSliceLeaky(Creators, req.arena, json, .{})
    else
        .{ .favorites = &.{}, .recent = &.{} };
    if (change) |edit| {
        try state.apply(req.arena, edit);
        const json = try std.json.Stringify.valueAlloc(req.arena, state, .{ .whitespace = .indent_2 });
        if (json.len >= 16 * 1024 * 1024) return error.TooLarge;
        var file = try dir.createFileAtomic(io, name, .{ .replace = true, .permissions = .fromMode(0o600) });
        defer file.deinit(io);
        try file.file.writeStreamingAll(io, json);
        try file.file.sync(io);
        try file.replace(io);
    }
    try res.json(state, .{});
}

test "creator migration merges once and history clearing leaves favorites intact" {
    var pool = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer pool.deinit();
    const arena = pool.allocator();
    const first: Favorite = .{ .id = "1", .name = "One", .url = "/one", .limit = "10", .colorIndex = 0 };
    const second: Favorite = .{ .id = "2", .name = "Two", .url = "/two", .limit = "10", .colorIndex = 0 };
    var state: Creators = .{ .favorites = &.{first}, .recent = &.{} };
    const old: Creators = .{ .favorites = &.{ first, second }, .recent = &.{.{ .creator = "One", .url = "/one", .limit = "10" }} };
    try state.apply(arena, .{ .migrate = old });
    try state.apply(arena, .{ .migrate = old });
    try std.testing.expectEqual(2, state.favorites.len);
    try std.testing.expectEqual(1, state.favorites[1].colorIndex);
    try state.apply(arena, .{ .visit = .{ .creator = "One", .url = "/ONE", .limit = "20" } });
    try std.testing.expectEqual(1, state.recent.len);
    try std.testing.expectEqualStrings("20", state.recent[0].limit);
    try state.apply(arena, .{ .clear = true });
    try std.testing.expectEqual(0, state.recent.len);
    try std.testing.expectEqual(2, state.favorites.len);
}
