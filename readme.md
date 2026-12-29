# Kemono

Browse Patreon creators and their posts in a local web app or from the terminal.

![Kemono Favorites showing the latest Patreon posts above the saved creators list](docs/favorites.png)

Requires Zig 0.17.0.

## Web app

```sh
zig build run -- --ui
```

Open [127.0.0.1:8080](http://127.0.0.1:8080). To use a different port, append `--port 9000`.

Favorites and recent searches are saved on disk and survive clearing browser data.

## Terminal

Pass a creator name or Patreon URL. Use `--limit` to set the maximum number of posts.

```sh
zig build run -- LMreactions --limit 20
zig build run -- https://www.patreon.com/LMreactions
```

Run the tests with `zig build test`.
