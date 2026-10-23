# Teams Attendance Sync - Azure AD Setup (one-time, for your Microsoft 365 admin)

This is a **one-time setup**, done once by whoever manages your company's
Microsoft 365 / Azure AD. After this, nobody ever has to log in to Teams
again for the sync to keep working - it reads every mapped department
channel automatically in the background.

## What this app needs, and why

AIMSBOT reads Microsoft Teams channel messages using Microsoft's own Graph
API, as an **application** (not as any specific person). This requires an
app registration in your Azure AD tenant, with these **Application**
permissions (not Delegated), each needing **admin consent**:

| Permission              | Why |
|--------------------------|-----|
| `Team.ReadBasic.All`     | List teams, so the admin picker in the dashboard can show them |
| `Channel.ReadBasic.All`  | List a team's channels |
| `ChannelMessage.Read.All`| Read the actual attendance messages |

## Steps

1. Go to **https://portal.azure.com** → **Azure Active Directory** →
   **App registrations** → **New registration**.
2. Name it something like `AIMSBOT Teams Sync`. Leave the redirect URI
   blank (not needed - this app never redirects a browser anywhere).
   Click **Register**.
3. On the app's **Overview** page, copy down:
   - **Application (client) ID**
   - **Directory (tenant) ID**
4. Go to **Certificates & secrets** → **New client secret**. Give it a
   description and an expiry (24 months is reasonable). Click **Add**, and
   **copy the secret VALUE immediately** - Azure only shows it once.
5. Go to **API permissions** → **Add a permission** → **Microsoft Graph** →
   **Application permissions**, and add all three:
   - `Team.ReadBasic.All`
   - `Channel.ReadBasic.All`
   - `ChannelMessage.Read.All`
6. Click **Grant admin consent for [your organization]** and confirm. The
   status column next to each permission should turn green ("Granted").

## Giving AIMSBOT those 3 values

In the AIMSBOT dashboard, go to **Admin Settings → Teams Attendance Sync**
(root admin only) and paste in:
- Tenant ID
- Client ID
- Client Secret

Tick **Enabled** and click **Save**. From this point on, the app polls
every mapped channel every 10 minutes automatically - no login, no
browser needing to stay open, nothing to run on any PC.

## Mapping which channel belongs to which office

Still in that same settings page, click **Load Teams list**, pick the
Team, pick the department's Channel inside it, pick which office
(Faisalabad/Lahore/Islamabad) that department belongs to, and click
**Add**. Repeat for every department channel that reports attendance.

## What happens after that

Whoever posts the daily attendance update in a mapped channel (in
whatever normal wording they already use, e.g. *"Ali called in sick,
informed absent today. Sara is running late, nobody approved it."*) gets
read automatically:
- Clear, unambiguous entries are applied straight to that employee's Tardy
  Points record.
- Anything the AI isn't confident about (unclear name, unclear reason) is
  left in the **Needs Review** queue on the same settings page, for a
  person to confirm or correct with one click - nothing is ever guessed
  silently onto someone's record without either high AI confidence or a
  human confirming it.

## Rotating or revoking access later

- To rotate the secret: **Certificates & secrets** → add a new one → paste
  the new value into the dashboard's config form (leave Tenant/Client ID
  as they are) → delete the old secret in Azure once the new one is saved.
- To fully disconnect: uncheck **Enabled** in the dashboard, or delete the
  app registration in Azure entirely.
