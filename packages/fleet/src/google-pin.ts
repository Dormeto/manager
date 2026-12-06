// The Google Cloud router image the manager's release names (router upgrade design 2026-12-06 §6.1): the release tool
// writes google-router.json in the commit that pins the router, with the digests of the three images it has just pushed
// and the access digest of the released manifest. Read from the manager's own code, bundled, never from the network;
// `{ "version": null }` until a release writes it.
import file from './google-router.json' with { type: 'json' };
import { readGooglePin, type GooglePinFile } from './clouds.js';

export const googlePin: GooglePinFile = readGooglePin(file);
