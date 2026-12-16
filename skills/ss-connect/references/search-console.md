# Connecting Google Search Console (the owner's own sign-in client)

SEO Suite does not run a sign-in service. Each owner makes their own small, free "sign-in client" in Google Cloud and keeps it on their computer (bring your own key). The steps below are what `providers_list` returns for `gsc`; read them one or two at a time and check each worked.

Labels on Google's pages change now and then. If a screen does not match, ask the owner what they see and look for the nearest button. Never guess a result: wait for the owner to say what happened.

## Before starting

- The site must already be in Search Console (search.google.com/search-console) and verified, with the Google account the owner will use here. If it is not, that comes first; verification can take a day for some methods.
- Use the SAME Google account for Google Cloud and for signing in later. Personal-mode clients only work for the account that made them.

## Steps

1. **Open Personal mode.** The `setupUrl` from `providers_list` opens Google Cloud's Personal mode page with "Desktop app" already chosen. Sign in with the account that owns the site in Search Console.
2. **Project.** Choose an existing Personal-mode project or "Create a new project". If Google says you are not allowed to create projects (a company account), pick an existing project or use a personal Google account.
3. **Client details.** Application type: **Desktop app**. Name: anything, for example `SEO Suite`. If "Use this client for an AI-powered agent" is shown, tick it. Accept the terms. Press **Continue**.
4. **Copy the client.** A box shows the **Client ID** (ends with `.apps.googleusercontent.com`) and the **Client secret**. The secret is shown ONCE. The owner can press "Download JSON" and keep that file private. Do not paste either into the chat.
5. **Enable the Search Console API.** In the same project: Library, search `Google Search Console API`, press Enable.
6. **Connect.** Ask the owner's agreement, then call `connection_begin` with provider `gsc`. On the page that opens: paste the Client ID and secret, press "Save and sign in with Google", choose the same Google account, and allow read-only access to Search Console. The page should say "Connected".
7. **Check.** Call `setup_checklist` (both Search Console items should be done), then `search_console_properties` with the owner's site URL to see which property covers it.

## When it fails

| What the page says | What it means | What to do |
|---|---|---|
| "does not look like a Client ID" | Something else was pasted. | Copy the Client ID again; it ends with `.apps.googleusercontent.com`. |
| "Google refused this account for this client" (`client_user_mismatch`) | A Personal-mode client was used with a different Google account. | Sign in with the account that made the client, or make the client again with the account that owns the site. |
| "You chose not to allow access" | Cancel was pressed at Google. | Start again and press Allow. |
| "Search Console access was not granted" | The Search Console box was unticked on Google's screen. | Start again and keep it ticked. |
| "the Google Search Console API is not enabled" | Step 5 was skipped. | Enable it, wait a minute, connect again. |
| "has no site in Search Console" | The account sees no property. | Add and verify the site in Search Console, or use the account that has it. |
| "did not accept the OAuth client" | Wrong secret, or the client was deleted. | Make a new client (step 3), then connect again. |

## The longer route (only if Personal mode is not possible)

When the site's Search Console access is shared across several Google accounts, or Personal mode is not offered: make the client the classic way (Google Auth Platform: Branding with an app name and support email; Audience: External; Data Access: add only `.../auth/webmasters.readonly`; Clients: Desktop app), then press **Publish app** on the Audience page. Staying in "Testing" makes the sign-in expire every 7 days. With only this read-only scope Google does not require a review. Explain this route only if the owner needs it.

## Disconnecting

`connection_remove` with provider `gsc` (after the owner agrees) revokes the sign-in at Google and deletes the client from this computer. The client itself still exists in Google Cloud; the owner can delete it there. Google deletes clients that are unused for six months by itself.
