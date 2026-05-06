"""One-time Google OAuth authorization script.

Run this once to generate google_token.json:
    python authorize_google.py

It will open your browser for Google sign-in. After granting access,
the token is saved and the MCP server will use it automatically.
"""

import os
from pathlib import Path
from google.oauth2.credentials import Credentials
from google.auth.transport.requests import Request
from google_auth_oauthlib.flow import InstalledAppFlow

SCOPES = ["https://www.googleapis.com/auth/calendar"]
DIR = Path(os.path.dirname(__file__))
CREDS_FILE = DIR / "google_credentials.json"
TOKEN_FILE = DIR / "google_token.json"

def main():
    if not CREDS_FILE.exists():
        print(f"ERROR: {CREDS_FILE} not found.")
        print("Download OAuth credentials from Google Cloud Console and save them there.")
        return

    creds = None
    if TOKEN_FILE.exists():
        creds = Credentials.from_authorized_user_file(str(TOKEN_FILE), SCOPES)

    if creds and creds.valid:
        print("Already authorized — token is valid.")
        return

    if creds and creds.expired and creds.refresh_token:
        print("Token expired, refreshing...")
        creds.refresh(Request())
    else:
        print("Opening browser for Google authorization...")
        flow = InstalledAppFlow.from_client_secrets_file(str(CREDS_FILE), SCOPES)
        creds = flow.run_local_server(port=0)

    TOKEN_FILE.write_text(creds.to_json())
    print(f"Token saved to {TOKEN_FILE}")
    print("You can now start the MCP server — calendar tools are ready.")

if __name__ == "__main__":
    main()
