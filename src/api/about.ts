// What the screen "Über Aperio" shows: this app's version, and what the core says of itself
// and of the libraries the app is built from.

import { hostCall } from '@aperio/shared';

import CalFfi from '../../modules/cal-ffi';

/** The store's version and build number, each empty where nobody tells. */
export function appVersion(): { version: string; build: string } {
  try {
    return CalFfi.appVersion();
  } catch {
    // A native module from before `appVersion`.
    return { version: '', build: '' };
  }
}

export const about = () => hostCall('about');

/** The licence the library at this place of the list comes with. */
export const libraryLicence = (at: number) => hostCall('library_licence', { at });
