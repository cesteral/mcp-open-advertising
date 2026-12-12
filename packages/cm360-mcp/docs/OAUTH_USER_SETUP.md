# CM360 OAuth User Login (stdio)

In stdio mode cm360-mcp can run as you, with your own Google login, instead of a service account. It uses a Google OAuth2 refresh token. This suits a developer trying the server locally; for shared or production use prefer a service account (`CM360_SERVICE_ACCOUNT_FILE` or `CM360_SERVICE_ACCOUNT_JSON`).

## Environment variables

Set all three, or none:

| Variable              | Secret | What it is                         |
| --------------------- | ------ | ---------------------------------- |
| `CM360_CLIENT_ID`     | no     | OAuth client ID (type Desktop)     |
| `CM360_CLIENT_SECRET` | yes    | OAuth client secret                |
| `CM360_REFRESH_TOKEN` | yes    | Refresh token for your Google user |

Rules, checked at startup:

- All three set: the server uses your user credentials.
- Only some set: startup fails and names the missing variables.
- Both these and `CM360_SERVICE_ACCOUNT_FILE` / `CM360_SERVICE_ACCOUNT_JSON` set: startup fails. Set one kind only.
- None set: the service account path applies as before.

HTTP mode is unaffected: clients send `X-Cesteral-Google-*` headers.

## Getting a refresh token

1. In a GCP project, enable the **Campaign Manager 360 API** (APIs & Services, Library).
2. Configure the OAuth consent screen: user type **External**, publishing status **Testing**, and add your own Google account under **Test users**.
3. Create an OAuth client ID of application type **Desktop app**. Note the client ID and secret.
4. Obtain a refresh token for the scopes `https://www.googleapis.com/auth/dfareporting` and `https://www.googleapis.com/auth/dfatrafficking` with `access_type=offline` and `prompt=consent`. For example, with the [OAuth 2.0 Playground](https://developers.google.com/oauthplayground): open its settings, tick "Use your own OAuth credentials", enter the client ID and secret, authorize both scopes, and exchange the code. (The Desktop client may need `https://developers.google.com/oauthplayground` allowed as a redirect; if Google rejects it, use any standard installed-app flow, such as a short script with `google-auth-library`.)
5. Put the three values in the environment of the stdio process (or `packages/cm360-mcp/.env`). Never commit them.

The Google account must have a Campaign Manager 360 user profile (`cm360_list_user_profiles` lists them).

Refresh tokens issued to an app in **Testing** mode expire after 7 days. When calls start failing with `invalid_grant`, repeat step 4.

## Claude Desktop example

```json
{
  "mcpServers": {
    "cm360-mcp-local": {
      "command": "node",
      "args": ["/absolute/path/to/packages/cm360-mcp/dist/index.js"],
      "env": {
        "CM360_CLIENT_ID": "<client id>",
        "CM360_CLIENT_SECRET": "<client secret>",
        "CM360_REFRESH_TOKEN": "<refresh token>"
      }
    }
  }
}
```
