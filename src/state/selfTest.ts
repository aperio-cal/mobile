import { Platform } from 'react-native';

import { appVersion } from '../api/about';
import CalFfi from '../../modules/cal-ffi';

// The self-test of the series in the phone's own calendars (rust/src/self_test.rs): only a real
// phone shows what EventKit and Android's provider make of a series that changes. It is for the
// test builds and goes with its screen, so its words stand here and not in the core's texts.

/** How far a run is (`State` in `self_test.rs`). */
export interface SelfTestState {
  running: boolean;
  done: number;
  of: number;
  differs: number;
  steps: number;
  left: number;
  report: string;
}

export const selfTestCalendars = async (): Promise<{ id: string; name: string }[]> =>
  JSON.parse(await CalFfi.selfTestCalendars());

/** How far it is; with the id of a calendar it starts there. */
export const selfTest = async (startIn: string | null = null): Promise<SelfTestState> =>
  JSON.parse(await CalFfi.selfTest(startIn));

/** The report as it is sent, with the app and the system it is from. */
export function selfTestReport(state: SelfTestState): string {
  const { version, build } = appVersion();
  return `Aperio ${version} (${build}), ${Platform.OS} ${Platform.Version}\n${state.report}`;
}

const DE = {
  title: 'Gerätekalender prüfen',
  hint: 'Die Selbstprobe prüft, was dieses Handy aus Serien macht, die sich ändern. Sie legt nacheinander Serien mit dem Titel „Aperio-Selbstprobe“ an, etwa zwei Monate in der Zukunft, ändert und löscht sie und räumt am Ende auf. Deine Termine fasst sie nicht an. Bricht sie ab, etwa weil du Aperio schließt, starte sie noch einmal: Zuerst löscht sie, was vom letzten Mal übrig ist.',
  which:
    'Nimm einen Kalender, den du mit niemandem teilst. Gehört er zu einem Konto, sind die Termine auch auf deinen anderen Geräten zu sehen, solange die Probe läuft.',
  calendar: 'Kalender',
  noCalendar: 'Es gibt keinen Kalender, in den Aperio schreiben darf.',
  noAccess:
    'Aperio kommt nicht an die Kalender dieses Handys. Richte zuerst unter „Konten“ den Gerätekalender ein und erlaube den Zugriff.',
  start: 'Selbstprobe starten',
  ask: 'Selbstprobe starten?',
  askBody: (calendar: string) =>
    `Aperio schreibt in den Kalender „${calendar}“ und räumt danach auf. Lass Aperio so lange offen. Auf Android kann es einige Minuten dauern, weil dein Konto die Termine zwischendurch abgleichen muss.`,
  cancel: 'Abbrechen',
  go: 'Starten',
  running: (done: number, of: number) => `Die Selbstprobe läuft: ${done} von ${of} Abläufen fertig.`,
  started: 'Die Selbstprobe läuft.',
  notStarted: 'Die Selbstprobe konnte nicht beginnen. Warum, steht im Bericht.',
  done: (good: number, steps: number) =>
    `Die Selbstprobe ist fertig: ${good} von ${steps} Schritten wie erwartet.`,
  partly: (done: number, of: number) =>
    `Nur ${done} von ${of} Abläufen wurden probiert: Der Kalender gehört zu keinem Konto, oder das Abgleichen dauerte zu lange. Näheres steht im Bericht.`,
  later:
    'Taucht „Aperio-Selbstprobe“ nach dem nächsten Abgleich doch noch einmal im Kalender auf, kannst du es löschen.',
  left: 'Nicht alles ließ sich wieder löschen. Suche im Kalender nach „Aperio-Selbstprobe“ und lösche von Hand, was du findest.',
  share: 'Bericht teilen',
  report: 'Bericht',
  failed: (why: string) => `Das ging nicht: ${why}`,
};

const EN: Words = {
  title: 'Check the device calendar',
  hint: 'The self-test checks what this phone makes of series that change. One after another it creates series titled “Aperio-Selbstprobe”, about two months ahead, changes and deletes them, and cleans up at the end. It does not touch your events. If it is broken off, for example because you close Aperio, start it again: it first deletes what is left from the last time.',
  which:
    'Choose a calendar you share with nobody. If it belongs to an account, the events also show on your other devices while the test runs.',
  calendar: 'Calendar',
  noCalendar: 'There is no calendar Aperio may write to.',
  noAccess:
    'Aperio cannot reach the calendars of this phone. First set up the device calendar under “Accounts” and allow access.',
  start: 'Start the self-test',
  ask: 'Start the self-test?',
  askBody: (calendar) =>
    `Aperio writes to the calendar “${calendar}” and cleans up afterwards. Keep Aperio open meanwhile. On Android it can take some minutes, as your account has to sync the events in between.`,
  cancel: 'Cancel',
  go: 'Start',
  running: (done, of) => `The self-test is running: ${done} of ${of} scenarios done.`,
  started: 'The self-test is running.',
  notStarted: 'The self-test could not start. The report says why.',
  done: (good, steps) => `The self-test is done: ${good} of ${steps} steps as expected.`,
  partly: (done, of) =>
    `Only ${done} of ${of} scenarios were tried: the calendar belongs to no account, or syncing took too long. The report says more.`,
  later:
    'If “Aperio-Selbstprobe” shows up in the calendar again after the next sync, you can delete it.',
  left: 'Not everything could be deleted again. Look for “Aperio-Selbstprobe” in the calendar and delete what you find by hand.',
  share: 'Share the report',
  report: 'Report',
  failed: (why) => `That did not work: ${why}`,
};

type Words = typeof DE;

/** What a run that is over says of itself. */
export function selfTestSaid({ steps, differs, done, of }: SelfTestState, words: Words): string {
  if (steps === 0) return words.notStarted;
  const said = words.done(steps - differs, steps);
  return done < of ? `${said} ${words.partly(done, of)}` : said;
}

export const selfTestWords = (language: string) => (language.startsWith('de') ? DE : EN);
