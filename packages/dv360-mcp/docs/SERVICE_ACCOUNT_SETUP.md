# DV360 Service Account Setup Guide

> To run stdio mode as your own Google user instead of a service account, see [OAUTH_USER_SETUP.md](./OAUTH_USER_SETUP.md).

This guide walks you through creating and configuring a Google Cloud service account for DV360 API access.

## Overview

The dv360-mcp server uses OAuth2 service account authentication to access the Display & Video 360 API. Service accounts provide:

- **Non-interactive authentication** - No user login required
- **API access control** - Fine-grained permissions via scopes
- **Security** - Credentials managed separately from code
- **Scalability** - Same credentials work across all server instances

## Prerequisites

- Google Cloud Project with billing enabled
- DV360 account access (Partner or Advertiser level)
- Permissions to create service accounts in GCP
- `gcloud` CLI installed (optional, for command-line setup)

## Step 1: Create Google Cloud Project

If you don't have a GCP project yet:

### Via Console

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Click **Select a project** → **New Project**
3. Enter project name (e.g., `my-dv360-project`)
4. Click **Create**

### Via CLI

```bash
gcloud projects create my-dv360-project --name="DV360 MCP"
gcloud config set project my-dv360-project
```

## Step 2: Enable Display & Video 360 API

### Via Console

1. Navigate to [APIs & Services > Library](https://console.cloud.google.com/apis/library)
2. Search for "Display & Video 360 API"
3. Click on **Display & Video 360 API**
4. Click **Enable**

### Via CLI

```bash
gcloud services enable displayvideo.googleapis.com
```

**Note**: The API may take a few minutes to fully enable.

## Step 3: Create Service Account

### Via Console

1. Go to [IAM & Admin > Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts)
2. Click **Create Service Account**
3. Fill in details:
   - **Name**: `dv360-mcp-service-account`
   - **Description**: `Service account for dv360-mcp server to access DV360 API`
4. Click **Create and Continue**
5. **Grant this service account access to project** (optional):
   - For basic setup, you can skip this step
   - For production, consider adding roles like `Logs Writer` for Cloud Logging
6. Click **Continue**
7. **Grant users access to this service account** (optional):
   - Skip for now
8. Click **Done**

### Via CLI

```bash
gcloud iam service-accounts create dv360-mcp-service-account \
  --display-name="DV360 MCP Service Account" \
  --description="Service account for dv360-mcp server to access DV360 API"
```

## Step 4: Create and Download Service Account Key

### Via Console

1. In the Service Accounts list, find your newly created account
2. Click the **⋮** (three dots) → **Manage keys**
3. Click **Add Key** → **Create new key**
4. Select **JSON** format
5. Click **Create**
6. The JSON key file will download automatically (e.g., `my-dv360-project-abc123.json`)

**⚠️ Security Warning**: This file contains sensitive credentials. Store it securely and never commit to version control.

### Via CLI

```bash
gcloud iam service-accounts keys create ~/dv360-service-account-key.json \
  --iam-account=dv360-mcp-service-account@my-dv360-project.iam.gserviceaccount.com
```

## Step 5: Give the Service Account Access in DV360

The service account needs to be a DV360 user before the API will answer for it.

1. Go to [Display & Video 360](https://displayvideo.google.com/)
2. Open the user management settings for the **partner** (or for a single **advertiser**, if you only need some)
3. Add a new user with the service account email:
   ```
   dv360-mcp-service-account@my-dv360-project.iam.gserviceaccount.com
   ```
4. Choose a role:
   - **Read only** - listing and reading entities only
   - **Standard** (or higher) - needed for create, update and delete
5. Save

Adding the user at the partner level covers all of its advertisers; at the advertiser level, repeat for each advertiser.

## Step 6: Give the Credentials to dv360-mcp

How the server gets the key depends on the transport:

- **Stdio** (Claude Desktop and other local clients): set one of these in the client's `env` block or in `packages/dv360-mcp/.env`:

  ```bash
  # Path to the JSON key (recommended)
  DV360_SERVICE_ACCOUNT_FILE=/absolute/path/to/dv360-service-account-key.json

  # Or the JSON key, base64-encoded
  DV360_SERVICE_ACCOUNT_JSON=$(base64 < ~/dv360-service-account-key.json | tr -d '\n')
  ```

  See [CLAUDE_DESKTOP_SETUP.md](./CLAUDE_DESKTOP_SETUP.md).

- **HTTP** (`MCP_AUTH_MODE=google-headers`, the default): the server holds no credentials. Each client sends `X-Cesteral-Google-Auth-Type: service_account` and `X-Cesteral-Google-Credentials: <base64 JSON key>` with its requests.

## Step 7: Verify Setup

Start the server in stdio mode with the key and watch the log on stderr:

```bash
cd packages/dv360-mcp
pnpm run build
MCP_TRANSPORT_MODE=stdio DV360_SERVICE_ACCOUNT_FILE=~/dv360-service-account-key.json node dist/index.js
# Expect: "Loading service account from file (stdio mode)" and "Starting in stdio mode"
```

Then call `dv360_list_entities` with `entityType: "advertiser"` and your `partnerId` from an MCP client. A 403 from DV360 means the user from Step 5 is missing or lacks the role.

## Required API Scopes

The service account needs the following OAuth2 scope:

```
https://www.googleapis.com/auth/display-video
```

This scope provides full access to DV360 API. The dv360-mcp server will request this scope when authenticating.

**Note**: The scope is requested programmatically by the server - you don't need to manually configure it.

## Security Best Practices

### 1. Credential Storage

**DO**:

- ✅ Store JSON key file in secure location (e.g., `~/.gcp/keys/`)
- ✅ Prefer `DV360_SERVICE_ACCOUNT_FILE` over embedding the key in config
- ✅ Set restrictive file permissions: `chmod 600 ~/dv360-service-account-key.json`

**DON'T**:

- ❌ Commit service account JSON to version control
- ❌ Share service account keys via email/chat
- ❌ Store unencrypted keys in CI/CD logs
- ❌ Use the same key across development and production

### 2. Access Control

- Grant minimum necessary permissions (read-only if possible)
- Add the service account only to the advertisers it needs (not the entire partner)
- Rotate keys regularly (every 90 days recommended)
- Audit service account usage via GCP logs

### 3. Key Rotation

To rotate a compromised or expired key:

1. Create new key (Step 4)
2. Update dv360-mcp configuration with new key
3. Test that new key works
4. Delete old key in GCP Console:
   - Go to Service Account → **Keys**
   - Click **⋮** on old key → **Delete**

### 4. Monitoring

Enable logging to detect suspicious activity:

```bash
# In .env
LOG_LEVEL=info
OTEL_ENABLED=true
```

Monitor for:

- Failed authentication attempts
- Unusual API request patterns
- Rate limit violations

## Troubleshooting

### Error: "Service account not found"

**Cause**: Service account email is incorrect or doesn't exist.

**Solution**:

```bash
# List all service accounts
gcloud iam service-accounts list

# Verify email matches configuration
```

### Error: "API has not been used in project before"

**Cause**: DV360 API not enabled in GCP project.

**Solution**:

```bash
gcloud services enable displayvideo.googleapis.com

# Wait 2-3 minutes for API to fully activate
```

### Error: "Service account does not have access to this advertiser"

**Cause**: Service account not added as a DV360 user.

**Solution**:

- Follow Step 5 to add the service account as a user at partner or advertiser level
- Wait a few minutes for permissions to propagate
- Check the user's role (Read only cannot write)

### Error: "Invalid JWT: Token must be a short-lived token"

**Cause**: Service account JSON might be corrupted or improperly encoded.

**Solution**:

```bash
# Decode and validate JSON structure
echo $DV360_SERVICE_ACCOUNT_JSON | base64 -d | jq .

# Look for required fields: type, project_id, private_key_id, private_key, client_email
```

### Error: "Request had insufficient authentication scopes"

**Cause**: The credentials were issued without the `display-video` scope, or (for a 403 on writes) the DV360 user has a read-only role.

**Solution**:

- The server requests `https://www.googleapis.com/auth/display-video` itself for a service account; for `oauth2` credentials, issue the refresh token with that scope
- In DV360, give the service account user a role that can write

### Server starts but all API calls fail

**Possible causes**:

1. Service account JSON not properly base64 encoded
2. Service account not added as a DV360 user
3. DV360 API not enabled

**Debugging steps**:

```bash
# 1. Verify JSON structure
echo $DV360_SERVICE_ACCOUNT_JSON | base64 -d | jq .

# 2. Check API is enabled
gcloud services list --enabled | grep displayvideo

```

## Additional Resources

- [Google Cloud Service Accounts Documentation](https://cloud.google.com/iam/docs/service-accounts)
- [DV360 API Authentication Guide](https://developers.google.com/display-video/api/guides/authentication)
- [OAuth2 Service Account Flow](https://developers.google.com/identity/protocols/oauth2/service-account)

## Support

For issues with:

- **GCP/Service Accounts**: Check [GCP Support](https://cloud.google.com/support)
- **DV360 API Access**: Contact your DV360 account manager
- **dv360-mcp server**: See main [README.md](../README.md) troubleshooting section

## Quick Reference

### Commands Cheat Sheet

```bash
# Create service account
gcloud iam service-accounts create dv360-mcp-service-account

# Enable DV360 API
gcloud services enable displayvideo.googleapis.com

# Create and download key
gcloud iam service-accounts keys create ~/dv360-key.json \
  --iam-account=dv360-mcp-service-account@PROJECT_ID.iam.gserviceaccount.com

# Base64 encode key
cat ~/dv360-key.json | base64

# List service accounts
gcloud iam service-accounts list

# Delete old key
gcloud iam service-accounts keys delete KEY_ID \
  --iam-account=dv360-mcp-service-account@PROJECT_ID.iam.gserviceaccount.com
```

### Service Account Email Format

```
<service-account-name>@<project-id>.iam.gserviceaccount.com
```

Example:

```
dv360-mcp-service-account@my-dv360-project.iam.gserviceaccount.com
```

### Required DV360 Permissions

| DV360 user role | Can Read | Can Create | Can Update | Can Delete |
| --------------- | -------- | ---------- | ---------- | ---------- |
| Read only       | ✅       | ❌         | ❌         | ❌         |
| Standard        | ✅       | ✅         | ✅         | ✅         |

For full dv360-mcp functionality, a role that can write (**Standard** or higher) is required.
