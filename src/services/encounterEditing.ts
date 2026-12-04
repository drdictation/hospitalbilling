import { db, logAudit } from '../db';
import type { Encounter, EncounterEdit, IdentityDraft } from '../types';

/** Save only deliberately edited fields and re-read the row inside the transaction. */
export async function saveEncounterEdit(encounterId: string, edit: EncounterEdit): Promise<boolean> {
  return db.transaction('rw', [db.encounters, db.patients, db.auditLogs], async () => {
    const encounter = await db.encounters.get(encounterId);
    if (!encounter) throw new Error('Encounter no longer exists.');
    if (!Object.keys(edit.identity).length && edit.hospital === undefined && !edit.mbsCodes) return false;

    const identity: IdentityDraft = {};
    for (const field of ['patientName', 'dob', 'mrn'] as const) {
      if (edit.identity[field] !== undefined) identity[field] = edit.identity[field].trim();
    }

    const now = new Date().toISOString();
    const identityEdited = Object.keys(identity).length > 0;
    const hospitalChanged = edit.hospital !== undefined && edit.hospital !== encounter.hospital;
    const needsReview = identityEdited || hospitalChanged;
    const updates: Partial<Encounter> = {
      hospital: edit.hospital ?? encounter.hospital,
      mbsCodes: edit.mbsCodes ?? encounter.mbsCodes,
      updatedAt: now,
      contentRevision: (encounter.contentRevision ?? 0) + 1,
      syncStatus: 'LOCAL_ONLY',
      syncErrorMessage: undefined,
    };

    if (identityEdited) updates.manualIdentity = { ...encounter.manualIdentity, ...identity };
    if (needsReview) {
      // Keep this correction on this encounter. Do not mutate demographics for
      // other encounters that may share the linked patient.
      const linked = encounter.patientId ? await db.patients.get(encounter.patientId) : undefined;
      updates.extractedData = {
        ...encounter.extractedData,
        patientName: (linked?.name && !/^UNKNOWN(?: PATIENT)?$/i.test(linked.name) ? linked.name : '') ||
          encounter.extractedData?.patientName,
        dob: linked?.dob || encounter.extractedData?.dob,
        mrn: linked?.mrn || encounter.extractedData?.mrn,
        ...encounter.manualIdentity,
        ...identity,
      };
      if (hospitalChanged && identity.mrn === undefined) {
        updates.extractedData.mrn = undefined;
        updates.manualIdentity = { ...updates.manualIdentity, mrn: '' };
      }
      if (identity.mrn !== undefined || hospitalChanged) {
        updates.extractedData.medicareNo = undefined;
      }
      updates.patientId = undefined;
      updates.patientMatchStatus = 'MANUAL_REVIEW';
      if (linked) {
        await db.patients.update(linked.id, {
          encounterIds: linked.encounterIds.filter((id) => id !== encounterId),
          updatedAt: now,
        });
      }
    }

    await db.encounters.update(encounterId, updates);
    await logAudit('RECORD_EDITED', encounterId, {
      fields: Object.keys(identity),
      hospitalChanged,
      billingCodesChanged: Boolean(edit.mbsCodes),
    });
    return true;
  });
}
