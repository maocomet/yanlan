import { MAX_RECALL_UNITS } from '../../context/recall-epoch-ledger.js';
import type { CandidateEvidence } from './scoring.js';

export interface BundledUnitResult {
  selectedIds: string[];
  candidates: CandidateEvidence[];
  effectiveUnits: number;
  includedDependencies: number;
  skippedSameEpoch: number;
  skippedMissingPerson: number;
  cappedCount: number;
}

/**
 * Resolves exact social_event -> social_person FK dependencies and caps output at
 * MAX_RECALL_UNITS (4). Each event + its linked person forms a single user-visible unit
 * unless that person was already delivered in the same Epoch or attached to an earlier unit
 * in the same selection.
 */
export async function bundleAndCapRecallUnits(input: {
  orderedIds: string[];
  byId: Map<string, CandidateEvidence>;
  resolvePerson: (personId: string) => Promise<CandidateEvidence | null>;
  epochDeliveredIds?: ReadonlySet<string>;
  maxUnits?: number;
}): Promise<BundledUnitResult> {
  const cap = input.maxUnits ?? MAX_RECALL_UNITS;
  const epochDelivered = input.epochDeliveredIds ?? new Set<string>();
  const resolved = new Map<string, CandidateEvidence>(input.byId);

  let skippedSameEpoch = 0;
  let skippedMissingPerson = 0;

  const eligible: CandidateEvidence[] = [];
  const position = new Map<string, number>();

  for (const id of input.orderedIds) {
    if (epochDelivered.has(id)) {
      skippedSameEpoch++;
      continue;
    }
    const meta = resolved.get(id);
    if (!meta || position.has(id)) continue;

    if (meta.kind === 'social_event') {
      if (!meta.person_id) {
        skippedMissingPerson++;
        continue;
      }
      if (!resolved.has(meta.person_id)) {
        const person = await input.resolvePerson(meta.person_id);
        if (!person) {
          skippedMissingPerson++;
          continue;
        }
        resolved.set(person.id, person);
      } else {
        // Re-verify person existence even if present in scored pool.
        const person = await input.resolvePerson(meta.person_id);
        if (!person) {
          skippedMissingPerson++;
          continue;
        }
        resolved.set(person.id, person);
      }
    }

    position.set(id, eligible.length);
    eligible.push(meta);
  }

  // If both a social_person and a referencing social_event were selected in the same turn,
  // merge the person into the event as its dependency so the pair counts as 1 unit instead of 2.
  const eventPersonIds = new Set(
    eligible.filter((c) => c.kind === 'social_event' && c.person_id).map((c) => c.person_id!),
  );
  const bundled = eligible.filter((c) => !(c.kind === 'social_person' && eventPersonIds.has(c.id)));

  // Preserve earliest slot priority when a standalone person appeared before its linked event.
  const firstEventForPerson = new Map<string, string>();
  for (const c of eligible) {
    if (c.kind === 'social_event' && c.person_id && !firstEventForPerson.has(c.person_id)) {
      firstEventForPerson.set(c.person_id, c.id);
    }
  }
  const sortOrder = (c: CandidateEvidence) => {
    const eventPos = position.get(c.id) ?? 0;
    if (c.kind === 'social_event' && c.person_id && firstEventForPerson.get(c.person_id) === c.id) {
      const personPos = position.get(c.person_id);
      if (personPos !== undefined) return Math.min(personPos, eventPos);
    }
    return eventPos;
  };
  bundled.sort((a, b) => sortOrder(a) - sortOrder(b));

  const limited = bundled.slice(0, cap);
  const cappedCount = Math.max(0, bundled.length - limited.length);

  const attachedPersons = new Set<string>();
  const dependencyIds = new Set<string>();
  const dependencyFor = new Map<string, string[]>();
  const primaryIds: string[] = [];
  const outCandidates: CandidateEvidence[] = [];

  for (const c of limited) {
    primaryIds.push(c.id);
    const copy: CandidateEvidence = { ...c };
    if (c.kind === 'social_event' && c.person_id) {
      const personId = c.person_id;
      if (!epochDelivered.has(personId) && !attachedPersons.has(personId)) {
        const person = resolved.get(personId);
        if (person) {
          attachedPersons.add(personId);
          dependencyIds.add(personId);
          copy.dependencies = [person.id];
          dependencyFor.set(person.id, [...(dependencyFor.get(person.id) ?? []), c.id]);
        }
      }
    }
    outCandidates.push(copy);
  }

  for (const personId of dependencyIds) {
    const person = resolved.get(personId);
    if (!person) continue;
    outCandidates.push({
      ...person,
      dependency_for: dependencyFor.get(personId),
    });
  }

  return {
    selectedIds: primaryIds,
    candidates: outCandidates,
    effectiveUnits: primaryIds.length,
    includedDependencies: dependencyIds.size,
    skippedSameEpoch,
    skippedMissingPerson,
    cappedCount,
  };
}
