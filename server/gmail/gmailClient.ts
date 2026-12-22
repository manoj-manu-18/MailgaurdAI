import { google, gmail_v1 } from 'googleapis';
import { getOAuth2Client } from './gmailAuth.js';
import { StoredTokens } from './gmailTypes.js';

export function getAuthenticatedGmailClient(tokens: StoredTokens, redirectUriOverride?: string): gmail_v1.Gmail {
  if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
    throw new Error('No valid OAuth tokens available to create Gmail client.');
  }

  const oauth2Client = getOAuth2Client(redirectUriOverride);
  oauth2Client.setCredentials(tokens);

  // Automatically capture refreshed access tokens emitted by google-auth-library
  // without clobbering an existing refresh_token with undefined.
  oauth2Client.on('tokens', (newTokens) => {
    if (tokens && newTokens) {
      if (newTokens.access_token !== undefined) tokens.access_token = newTokens.access_token;
      if (newTokens.refresh_token !== undefined) tokens.refresh_token = newTokens.refresh_token;
      if (newTokens.scope !== undefined) tokens.scope = newTokens.scope;
      if (newTokens.token_type !== undefined) tokens.token_type = newTokens.token_type;
      if (newTokens.expiry_date !== undefined) tokens.expiry_date = newTokens.expiry_date;
    }
  });

  return google.gmail({ version: 'v1', auth: oauth2Client });
}
