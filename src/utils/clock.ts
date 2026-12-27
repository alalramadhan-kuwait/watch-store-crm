import { fencesNear, clockIn as portalClockIn, clockOut as portalClockOut } from '../shared/portal';
import type { Geofence } from '../shared/portalRules';
import { locationBlockedMessage, CORRECTION_FALLBACK } from './locationHelp';

/**
 * Clocking in and out, in one place.
 *
 * My Portal and the first screen both clock people in and out, and both must
 * apply the same location check with the same words. So the check lives here
 * and neither page has its own copy.
 */

export function getPosition(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('GPS is not supported on this device')); return; }
    navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 15000 });
  });
}

export type ClockInResult = { ok: true; fence: string } | { ok: false; error: string };

/** Clock in at whichever workplace the phone is standing in, or say why not. */
export async function clockInHere(input: {
  userId: string;
  employeeName: string;
  geofences: Geofence[];
  /** Whether a clock-in at this moment counts as late. */
  isLate: (at: Date) => boolean;
}): Promise<ClockInResult> {
  if (input.geofences.length === 0) return { ok: false, error: 'No store location is set up yet. Ask your manager to add one.' };
  try {
    const { coords: { latitude, longitude, accuracy } } = await getPosition();
    const near = fencesNear(input.geofences, { latitude, longitude, accuracy });
    const matched = near.find(n => n.inside)?.fence ?? null;
    if (!matched) {
      /* Name every workplace, not just the closest one. Someone who covers
         two shops reads "you are 340m from Avenues" as "this account is tied
         to Avenues", which is not what it says and not what the rule is. */
      const all = near.map(n => `${n.fence.name} ${Math.round(n.metres)}m`).join(', ');
      return { ok: false, error: `You are not at any workplace, so there is nothing to clock in to. You can clock in at whichever one you are standing in — right now you are ${all} away.` };
    }
    const err = await portalClockIn({
      userId: input.userId, employeeName: input.employeeName, fenceName: matched.name,
      position: { latitude, longitude, accuracy },
      isLate: input.isLate(new Date()),
    });
    return err ? { ok: false, error: err } : { ok: true, fence: matched.name };
  } catch (err) {
    const e = err as { code?: number; message?: string };
    if (e.code === 1) return { ok: false, error: `${locationBlockedMessage()}\n${CORRECTION_FALLBACK}` };
    if (e.code === 3) return { ok: false, error: 'Getting your location took too long. Try again.' };
    return { ok: false, error: e.message ?? 'Could not get your location.' };
  }
}

/**
 * Close the shift, with or without a location.
 *
 * A clock-out has never needed one — there is no geofence test on leaving,
 * only a flag — so refusing to write without a GPS fix enforced a rule that
 * does not exist and left the day open instead. The leaving time is what
 * matters and the phone knows it; "we could not confirm where" is a better
 * answer than a day that never ended.
 *
 * Returns the database's refusal, if any, and why the location is missing, if it is.
 */
export async function clockOutNow(recordId: string): Promise<{ error: string | null; noLocation: string | null }> {
  let where: { latitude: number; longitude: number; accuracy: number } | null = null;
  let why: string | null = null;
  try {
    const { coords } = await getPosition();
    where = { latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy };
  } catch (err) {
    const e = err as { code?: number; message?: string };
    why = e.code === 1 ? locationBlockedMessage('clock out')
        : e.code === 3 ? 'Your phone took too long to find you.'
        : e.message ?? 'Your phone could not say where you are.';
  }
  const error = await portalClockOut(recordId, where);
  return { error, noLocation: error ? null : why };
}
