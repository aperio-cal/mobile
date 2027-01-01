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
  hint: 'Die Selbstprobe prüft, was dieses Handy aus Serien macht, die sich ändern. Sie legt nacheinander Serien mit dem Titel „Aperio-Selbstprobe“ an, etwa zwei Monate in der Zukunft, ändert und löscht sie und räumt am Ende auf. Deine Termine fasst sie nicht an.',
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
  done: (good: number, steps: number) =>
    `Die Selbstprobe ist fertig: ${good} von ${steps} Schritten wie erwartet.`,
  left: 'Nicht alles ließ sich wieder löschen. Suche im Kalender nach „Aperio-Selbstprobe“ und lösche von Hand, was du findest.',
  share: 'Bericht teilen',
  report: 'Bericht',
  failed: (why: string) => `Das ging nicht: ${why}`,
};

const EN: typeof DE = {
  title: 'Check the device calendar',
  hint: 'The self-test checks what this phone makes of series that change. One after another it creates series titled “Aperio-Selbstprobe”, about two months ahead, changes and deletes them, and cleans up at the end. It does not touch your events.',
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
  done: (good, steps) => `The self-test is done: ${good} of ${steps} steps as expected.`,
  left: 'Not everything could be deleted again. Look for “Aperio-Selbstprobe” in the calendar and delete what you find by hand.',
  share: 'Share the report',
  report: 'Report',
  failed: (why) => `That did not work: ${why}`,
};

export const selfTestWords = (language: string) => (language.startsWith('de') ? DE : EN);
