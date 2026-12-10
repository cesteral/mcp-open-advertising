# DV360 OAuth User Login (stdio)

In stdio mode dv360-mcp can run as you, with your own DV360 login, instead of a service account. It uses a Google OAuth2 refresh token. This suits a developer trying the server locally; for shared or production use prefer a [service account](./SERVICE_ACCOUNT_SETUP.md).

## Environment variables

Set all three, or none:

| Variable              | Secret | What it is                         |
| --------------------- | ------ | ---------------------------------- |
| `DV360_CLIENT_ID`     | no     | OAuth client ID (type Desktop)     |
| `DV360_CLIENT_SECRET` | yes    | OAuth client secret                |
| `DV360_REFRESH_TOKEN` | yes    | Refresh token for your Google user |

Rules, checked at startup:

- All three set: the server uses your user credentials.
- Only some set: startup fails and names the missing variables.
- Both these and `DV360_SERVICE_ACCOUNT_FILE` / `DV360_SERVICE_ACCOUNT_JSON` set: startup fails. Set one kind only.
- None set: the service account path applies as before.

HTTP mode is unaffected: clients send `X-Cesteral-Google-*` headers.

## Getting a refresh token

1. In a GCP project, enable the **Display & Video 360 API** (APIs & Services, Library).
2. Configure the OAuth consent screen: user type **External**, publishing status **Testing**, and add your own Google account under **Test users**.
3. Create an OAuth client ID of application type **Desktop app**. Note the client ID and secret.
4. Obtain a refresh token for the scope `https://www.googleapis.com/auth/display-video` with `access_type=offline` and `prompt=consent`. For example, with the [OAuth 2.0 Playground](https://developers.google.com/oauthplayground): open its settings, tick "Use your own OAuth credentials", enter the client ID and secret, authorize that scope, and exchange the code. (The Desktop client may need `https://developers.google.com/oauthplayground` allowed as a redirect; if Google rejects it, use any standard installed-app flow, such as a short script with `google-auth-library`.)
5. Put the three values in the environment of the stdio process (or `packages/dv360-mcp/.env`). Never commit them.

The Google account must have access to the DV360 partners or advertisers you want to reach.

Refresh tokens issued to an app in **Testing** mode expire after 7 days. When calls start failing with `invalid_grant`, repeat step 4.

## Claude Desktop example

```json
{
  "mcpServers": {
    "dv360-mcp-local": {
      "command": "node",
      "args": ["/absolute/path/to/packages/dv360-mcp/dist/index.js"],
      "env": {
        "DV360_CLIENT_ID": "<client id>",
        "DV360_CLIENT_SECRET": "<client secret>",
        "DV360_REFRESH_TOKEN": "<refresh token>"
      }
    }
  }
}
```
