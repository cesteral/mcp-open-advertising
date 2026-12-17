# DBM OAuth User Login (stdio)

In stdio mode dbm-mcp can run as you, with your own Google login, instead of a service account. It uses a Google OAuth2 refresh token. This suits a developer trying the server locally; for shared or production use prefer a service account (`SERVICE_ACCOUNT_FILE` or `SERVICE_ACCOUNT_JSON`).

## Environment variables

Set all three, or none:

| Variable            | Secret | What it is                         |
| ------------------- | ------ | ---------------------------------- |
| `DBM_CLIENT_ID`     | no     | OAuth client ID (type Desktop)     |
| `DBM_CLIENT_SECRET` | yes    | OAuth client secret                |
| `DBM_REFRESH_TOKEN` | yes    | Refresh token for your Google user |

Rules, checked at startup:

- All three set: the server uses your user credentials.
- Only some set: startup fails and names the missing variables.
- Both these and `SERVICE_ACCOUNT_FILE` / `SERVICE_ACCOUNT_JSON` set: startup fails. Set one kind only.
- None set: the service account path applies as before.

HTTP mode is unaffected: clients send `X-Cesteral-Google-*` headers.

## Getting a refresh token

1. In a GCP project, enable the **DoubleClick Bid Manager API** and the **Display & Video 360 API** (APIs & Services, Library). The second is used only by `dbm_list_partners` and `dbm_list_advertisers`.
2. Configure the OAuth consent screen: user type **External**, publishing status **Testing**, and add your own Google account under **Test users**.
3. Create an OAuth client ID of application type **Desktop app**. Note the client ID and secret.
4. Obtain a refresh token for the scopes `https://www.googleapis.com/auth/doubleclickbidmanager` and `https://www.googleapis.com/auth/display-video` with `access_type=offline` and `prompt=consent`. (A token for the first alone still runs every reporting tool; only the two listing tools then refuse.) For example, with the [OAuth 2.0 Playground](https://developers.google.com/oauthplayground): open its settings, tick "Use your own OAuth credentials", enter the client ID and secret, authorize both scopes, and exchange the code. (The Desktop client may need `https://developers.google.com/oauthplayground` allowed as a redirect; if Google rejects it, use any standard installed-app flow, such as a short script with `google-auth-library`.)
5. Put the three values in the environment of the stdio process (or `packages/dbm-mcp/.env`). Never commit them.

The Google account must have access to the DV360 partners or advertisers whose reports you want to run.

Refresh tokens issued to an app in **Testing** mode expire after 7 days. When calls start failing with `invalid_grant`, repeat step 4.

## Claude Desktop example

```json
{
  "mcpServers": {
    "dbm-mcp-local": {
      "command": "node",
      "args": ["/absolute/path/to/packages/dbm-mcp/dist/index.js"],
      "env": {
        "DBM_CLIENT_ID": "<client id>",
        "DBM_CLIENT_SECRET": "<client secret>",
        "DBM_REFRESH_TOKEN": "<refresh token>"
      }
    }
  }
}
```
