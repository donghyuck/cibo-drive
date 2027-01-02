# Cibo Drive 0.2.8 reviewer workspace

Use the existing Cibo Drive plugin. At /api/oauth/reviewer sign in as atlas-review with the password in the portal. No registration, email or MFA is needed. The optional email path is limited to the review mailbox. Connect ChatGPT in the same browser, approve only the Atlas demo screen, and use only sample data. Exit demo after testing.

Reopening /api/oauth/reviewer in the same browser returns to the session's Atlas team drive. The two public plans are samples. Upload a fictional UTF-8 .txt file (16 KiB maximum, five files per session), then ask ChatGPT to search for a unique phrase. The source link opens only in the same signed-in browser. The temporary drive has no membership in production teams.

Production uses the existing NAVER connection through a fixed adapter. Temporary uploads use server-generated reviewer/atlas/<uuid>/sample.bin objects. Each upload is encrypted, read back and checked. The encryption key is discarded after verification. The checked text is kept in the session for search. Sign-out and session expiry trigger deletion. An abrupt process restart or failed cleanup can leave unreadable ciphertext. Never expire the entire reviewer/atlas/ prefix. Restrict cleanup to temporary UUID/sample.bin objects and exclude shared/. The underlying credential has broader access than the adapter.

The login verifier is the lowercase SHA-256 digest of a random 32-byte base64url password. Provision CIBO_ATLAS_VERIFIER at runtime or inject only that digest into the private deployment artifact. Never store a password in version control, logs or the plugin ZIP. Rotate the verifier and portal credential together. A clean build without a configured verifier disables password sign-in.

Browser sessions last one hour. Access tokens last up to 30 minutes and refresh cannot extend the session. Sessions and OAuth grants are local to one API process. Restart invalidates sessions. Expired requests are inaccessible after 30 minutes or session expiry, whichever comes first. Logout revokes the session and its grants. Synthetic Atlas plan URLs are public. Mail and SVN proposals have no delivery or commit transport. The original sign-in tab must stay in the same browser profile for approvals. No real recipients or private file contents should be used.

Run npm run build -w @cibo/api and node apps/api/compat/check-reviewer.mjs. This tests the isolated API, not ChatGPT routing. ATLAS_CAPTURE=yes emits synthetic results without access tokens. Do not enable CIBO_SELF_CHECK unless explicitly authorized to send an owner-only test email.

## ChatGPT web verification

The public submission ZIP and the website build use the same portable MCP declaration. The separately authorized private web test connection exercises only the deployed server. The desktop marketplace test uses native discovery and an explicit test login. Neither test proves that a public directory installation works.

For a custom web connection use the HTTPS endpoint ending in /api/mcp. Choose the provided OAuth client cibo-chatgpt with token authentication none and no secret. Select only documents:read in default and required scopes. The desktop registration endpoint accepts only a native loopback client. Never use that registration mode for a web client.

Sign in to Atlas first in the same browser profile. An expired Atlas cookie must never route to a production account. The updated API offers sign-in with a single-use request valid for five minutes. After signing in, verify the Atlas banner and approve the displayed scopes separately. If the ChatGPT request has timed out, reconnect the same private entry.

Start a new chat with the private connection selected. Request the Atlas pilot start date with a citation. Require a search_passages call and the source link for 15 March 2027. A portal scan, a login screen or a response without a tool call does not meet this criterion. Do not send mail or make any external changes.

Service administrators manage persistent UTF-8 TXT samples in Atlas Demo (10 files, 16 KiB each). The reviewer_drive binding assigns reviewer/atlas/ to atlas-review through the existing NAVER connection. Encrypted shared samples under reviewer/atlas/shared/ survive logout and are visible to all Atlas reviewer sessions. Use synthetic data only.
