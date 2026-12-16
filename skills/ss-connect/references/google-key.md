# Getting a free Google key (PageSpeed Insights and Chrome real-visitor data)

Read these steps to the owner one or two at a time. The Google Cloud console is in English and its layout changes now and then; if a screen does not match, ask the owner what they see and look for the closest button. A free Google account is enough. No payment card is needed for these APIs.

## Steps

1. **Open the console.** Go to https://console.cloud.google.com/ and sign in with the Google account the owner uses for the business. If it asks to accept terms, accept them.
2. **Pick or create a project.** At the top left there is a project selector. If the owner already has a project, use it. Otherwise choose "New project", give it any name (for example `seo-suite`), and press Create. Wait until it is selected at the top.
3. **Enable the API.** Open the menu, go to "APIs & Services", then "Library". Search for `PageSpeed Insights API`, open it, and press **Enable**. For real-visitor data, do the same for `Chrome UX Report API`: it is a separate API, and a key that works for one gets "not allowed" from the other until it is enabled. One key can serve both.
4. **Create the key.** Go to "APIs & Services", then "Credentials". Press "Create credentials", then "API key". A box shows the key: that text is the key. Do not paste it anywhere except the page SEO Suite opens.
5. **Restrict the key (recommended).** In the same box press "Edit API key" (or open the key from the list). Under "API restrictions" choose "Restrict key" and tick `PageSpeed Insights API` (and `Chrome UX Report API` if enabled). Save. This way a leaked key can only do those things.
6. **Copy it.** Use the copy button next to the key. Then come back and tell the agent the key is ready.

## What each thing is

- A **project** is a folder in Google Cloud that holds settings and quotas. Quotas are counted per project.
- An **API key** is a password-like text that tells Google which project is making the request. It is free here.
- An **API restriction** limits which Google services the key may call.

## When it fails

| What the page or tool says | What it means | What to do |
|---|---|---|
| `key_invalid` / "did not accept the key" | The text pasted is not a valid key, or it was deleted. | Copy the key again from Credentials. Check no space was added at the start or end. |
| `api_not_enabled` / "not allowed for it" | The key is real, but the API was not enabled for this project, or the key's restriction does not include it. | Go back to step 3 and press Enable; then step 5 and add the API to the restriction. Wait a minute and try again. |
| `quota_limited` | The free daily or per-minute quota is used up. | Wait. The quota page of the project in the Google Cloud console shows the exact numbers. Do not invent a number. |
| The page says "Too many tries" | Five wrong attempts closed it. | Ask the agent to start the connection again. |
| The page did not open | No browser could be opened (for example on a remote machine). | Copy the `pageAddress` the tool returned into a browser on the same computer. It only works on that computer. |

## If the owner pasted the key into the chat by mistake

Do not repeat it or use it. Tell the owner to treat it as exposed: in the console open Credentials, delete that key, make a new one, and paste the new one only on the local page.
