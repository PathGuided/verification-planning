// How a check establishes its result, and what that kind of check cannot show.
// `rank` orders checks for a reader: lower ranks separate a true claim from a
// false one more sharply. The rank is a judgment, not a measurement.
export const RECEIPT_TYPES = Object.freeze([
  { id: 'tried-to-break-it', label: 'Tried to break it', rank: 0, shows: 'The named abuse or failure condition is refused.', limit: 'Abuses or failures nobody named.' },
  { id: 'compared-it', label: 'Compared it', rank: 1, shows: 'Agreement with an independent answer on the cases compared.', limit: 'Cases not compared, or cases where both answers are wrong.' },
  { id: 'rehearsed-it', label: 'Rehearsed it', rank: 2, shows: 'The procedure works on a disposable copy.', limit: 'That it was run for real, or works on data unlike the copy.' },
  { id: 'used-it', label: 'Used it', rank: 3, shows: 'The path works end to end in that environment.', limit: 'Cases the path did not visit.' },
  { id: 'ran-it', label: 'Ran it', rank: 4, shows: 'The behavior for the cases in the check.', limit: 'That the running application reaches that code.' },
  { id: 'measured-it', label: 'Measured it', rank: 5, shows: 'The measurement, on that machine and data.', limit: 'Behavior under other load.' },
  { id: 'read-it', label: 'Read it', rank: 6, shows: 'The named concern was looked for in named code and not found.', limit: 'Concerns not named.' },
  { id: 'looked-at-it', label: 'Looked at it', rank: 7, shows: 'What appeared, in the states captured.', limit: 'That anything was saved, permitted or correct underneath.' },
  { id: 'watched-it', label: 'Watched it', rank: 8, shows: 'What happened after release.', limit: 'Anything until the change is released and observed.' },
].map(Object.freeze));

const byId = new Map(RECEIPT_TYPES.map(type => [type.id, type]));
export const receiptType = id => byId.get(id) ?? null;
