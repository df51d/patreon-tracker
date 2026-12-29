const std = @import("std");
const patreon = @import("patreon.zig");
const web = @import("web.zig");
const zio = @import("zio");

pub const std_options_debug_io = zio.debug_io;

const Cli = struct {
    creator: []const u8,
    limit: u16 = patreon.default_limit,
};

pub fn main(init: std.process.Init) !void {
    const gpa = init.gpa;
    const arena = init.arena.allocator();

    const rt = try zio.Runtime.init(gpa, .{});
    defer rt.deinit();

    var stdout_buffer: [4096]u8 = undefined;
    var stdout_file_writer: std.Io.File.Writer = .init(.stdout(), rt.io(), &stdout_buffer);
    const out = &stdout_file_writer.interface;

    run(init, arena, rt.io(), out) catch |err| {
        out.flush() catch {};
        std.debug.print("error: {s}\n", .{@errorName(err)});
        std.process.exit(1);
    };

    try out.flush();
}

fn run(
    init: std.process.Init,
    arena: std.mem.Allocator,
    io: std.Io,
    out: *std.Io.Writer,
) !void {
    const args = try init.minimal.args.toSlice(arena);
    if (args.len > 1 and std.mem.eql(u8, args[1], "--ui")) {
        const port = if (args.len == 2)
            web.default_port
        else if (args.len == 4 and std.mem.eql(u8, args[2], "--port"))
            std.fmt.parseInt(u16, args[3], 10) catch return error.InvalidArguments
        else
            return error.InvalidArguments;
        if (port == 0) return error.InvalidArguments;
        return web.serve(init.gpa, io, out, port, init.environ_map);
    }

    const cli = (try parseArgs(args)) orelse {
        try printUsage(out);
        return;
    };

    const creator_url = try patreon.normalizeCreatorUrl(arena, cli.creator);
    const feed = try patreon.fetchPosts(arena, io, creator_url, cli.limit);
    defer feed.deinit();
    const posts = feed.posts.value.data;

    if (posts.len == 0) {
        try out.print("No public posts found for {s}\n", .{creator_url});
        return;
    }

    try out.print("{d} post(s) from {s}\n\n", .{ posts.len, creator_url });

    for (posts) |post| {
        const attrs = post.attributes;

        if (attrs.published_at) |published_at| {
            try out.print("{s}", .{published_at[0..@min(published_at.len, 10)]});
        } else {
            try out.writeAll("unknown-date");
        }

        try out.print("  {s}\n", .{attrs.title orelse "(untitled)"});

        if (attrs.url) |url| {
            try out.print("  {s}\n", .{url});
        } else if (post.id) |id| {
            try out.print("  https://www.patreon.com/posts/{s}\n", .{id});
        }

        const locked = if (attrs.current_user_can_view) |can_view| !can_view else false;

        if (attrs.post_type) |post_type| {
            try out.print("  {s}", .{post_type});
            if (attrs.is_paid) try out.writeAll(" (paid)");
            if (locked) try out.writeAll(" (locked)");
            try out.writeByte('\n');
        } else if (attrs.is_paid or locked) {
            if (attrs.is_paid) try out.writeAll("  paid");
            if (locked) try out.writeAll("  locked");
            try out.writeByte('\n');
        }

        if (attrs.content) |content| {
            if (content.len != 0) {
                try out.writeAll("  ");
                try patreon.writePreview(out, content, 200);
                try out.writeByte('\n');
            }
        }

        try out.writeByte('\n');
    }
}

fn parseArgs(args: []const []const u8) !?Cli {
    var creator: ?[]const u8 = null;
    var limit: u16 = patreon.default_limit;

    var i: usize = 1;
    while (i < args.len) : (i += 1) {
        const arg = args[i];

        if (std.mem.eql(u8, arg, "-h") or std.mem.eql(u8, arg, "--help")) {
            return null;
        }

        if (std.mem.eql(u8, arg, "--limit")) {
            i += 1;
            if (i >= args.len) return error.InvalidArguments;
            limit = try patreon.parseLimit(args[i]);
            continue;
        }

        if (std.mem.startsWith(u8, arg, "--limit=")) {
            limit = try patreon.parseLimit(arg["--limit=".len..]);
            continue;
        }

        if (std.mem.startsWith(u8, arg, "-")) return error.InvalidArguments;
        if (creator != null) return error.InvalidArguments;
        creator = arg;
    }

    if (creator == null) return null;
    return .{ .creator = creator.?, .limit = limit };
}

fn printUsage(out: *std.Io.Writer) !void {
    try out.writeAll(
        \\Usage: kemono <patreon-creator> [--limit N]
        \\       kemono --ui [--port N]
        \\
        \\Examples:
        \\  kemono https://www.patreon.com/LMreactions
        \\  kemono LMreactions --limit 20
        \\
    );
}

test {
    _ = patreon;
    _ = web;
}
