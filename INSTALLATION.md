# MonarchMoney MCP Server - Installation Guide

The server runs from source. There is no published package or bundle.

## Prerequisites

- Node.js 20.19 or later
- A MonarchMoney account

## 1. Get the SDK and the server

The server uses the SDK from a folder beside it, so clone both into the same directory:

```bash
git clone https://github.com/don4of4/monarchmoney-ts.git
(cd monarchmoney-ts && npm ci && npm run build)

git clone https://github.com/don4of4/monarchmoney-ts-mcp.git
cd monarchmoney-ts-mcp
npm ci
npm run build
```

## 2. Set credentials

```bash
cp .env.example .env
```

Set either `MONARCH_TOKEN` or `MONARCH_EMAIL` and `MONARCH_PASSWORD`:

- `MONARCH_TOKEN`: an existing session token. When it is set, the server does not log in.
- `MONARCH_EMAIL` and `MONARCH_PASSWORD`: your MonarchMoney login.
- `MONARCH_MFA_SECRET`: your TOTP secret key, if the account uses an authenticator app. MonarchMoney shows it when you set the app up.

The server always reads the `.env` in its own folder. Values there win over values the MCP client passes in.

## 3. Configure Claude Desktop

**macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
**Linux:** `~/.config/claude-desktop/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "monarchmoney": {
      "command": "node",
      "args": ["/full/path/to/monarchmoney-ts-mcp/dist/index.js"]
    }
  }
}
```

Restart Claude Desktop, then ask "What accounts do I have?"

## Troubleshooting

- **Cannot find module 'monarchmoney'**: the SDK folder is missing beside this one, or it was not built. Repeat step 1.
- **`ERR_REQUIRE_ESM`**: Node.js is older than 20.19.
- **Unauthorized**: the token in `.env` has expired. Replace it and call the tool again. The server reads the new token without a restart.

See [examples/query-examples.md](examples/query-examples.md) for questions to ask.
