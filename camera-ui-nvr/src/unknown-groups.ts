// The unknown faces put together by person. A group is compared by the mean of its faces, not face by face: one picture
// of a passer-by is turned or blurred in its own way, and what is the same in several of them is the person.

import { dot, normalize } from './vectors.js';

export interface GroupedFace {
  id: string;
  /** the group the face is in already */
  group?: string;
  /** unit length */
  vec: Float32Array;
  /** the segment of the event it was seen in */
  slot: string;
  /** from when to when it was in the picture, when the server says so */
  seen?: [number, number];
  /** the group the user took it out of, DISSOLVED before it when nobody was left in that group */
  apartFrom?: string;
}

/** Of a group the user took apart altogether every face is somebody else. Two taken out of a group that stays may be one person. */
export const DISSOLVED = 'dissolved:';

interface Group {
  key?: string;
  faces: GroupedFace[];
  /** unit length */
  mean: Float32Array;
}

/**
 * How alike two groups (or a group and an enrolled person) are at least to be one person, by the faces of the bigger one.
 * Measured on the test recorder (2027-01-01): a stranger came to 0.32 at most of the mean of three or more faces, two
 * single faces of strangers reach 0.45 once in 5000. On 106 faces of seven known people the groups held 36 % of the
 * pairs of one person and no stranger; comparing face by face as before found 2 %.
 */
export function samePersonFrom(faces: number): number {
  return faces >= 3 ? 0.38 : faces === 2 ? 0.42 : 0.45;
}
/** Two groups this close to a face are both as likely: it joins neither, unless the two may be one person themselves. */
const TIE = 0.03;
/** Less alike than this are two people: a face between them does not link them, and more than half of a group is more like it. */
const TWO_PEOPLE = 0.2;

export class UnknownGroups {
  private readonly groups = new Set<Group>();

  constructor(
    faces: Iterable<GroupedFace>,
    private readonly newKey: () => string,
  ) {
    const byKey = new Map<string, GroupedFace[]>();
    for (const face of faces) {
      if (!face.group) this.groups.add({ faces: [face], mean: face.vec });
      else {
        const list = byKey.get(face.group);
        if (list) list.push(face);
        else byKey.set(face.group, [face]);
      }
    }
    for (const [key, list] of byKey) this.groups.add({ key, faces: list, mean: meanOf(list.map((face) => face.vec)) });
  }

  /**
   * Adds a face, or looks again for the group of one whose vector changed: it joins the group it is like, and groups its
   * addition made alike become one. Returns the faces whose group changed and the groups that went into another.
   */
  public place(face: GroupedFace): { moved: GroupedFace[]; joined: [from: string, into: string][] } {
    const home = [...this.groups].find((group) => group.faces.some((other) => other.id === face.id));
    if (home) {
      home.faces = home.faces.map((other) => (other.id === face.id ? { ...face, group: other.group } : other));
      home.mean = meanOf(home.faces.map((other) => other.vec));
    }
    let current = home ?? { faces: [face], mean: face.vec };
    this.groups.add(current);
    const moved = new Map<string, GroupedFace>();
    const joined: [string, string][] = [];
    for (let other = this.closest(current); other; other = this.closest(current)) {
      const [into, from] = (other.key ? other.faces.length : 0) >= (current.key ? current.faces.length : 0) ? [other, current] : [current, other];
      into.key ??= this.newKey();
      for (const member of [...into.faces, ...from.faces]) {
        if (member.group !== into.key) moved.set(member.id, member);
        member.group = into.key;
      }
      if (from.key) {
        // the two are one group now: what was taken out of either stays out
        joined.push([from.key, into.key]);
        for (const group of this.groups) for (const member of group.faces) if (member.apartFrom === from.key) member.apartFrom = into.key;
      }
      into.faces.push(...from.faces);
      into.mean = meanOf(into.faces.map((member) => member.vec));
      this.groups.delete(from);
      current = into;
    }
    return { moved: [...moved.values()], joined };
  }

  private closest(group: Group): Group | undefined {
    let best: Group | undefined;
    let margin = -Infinity;
    const rivals: [Group, number][] = [];
    for (const other of this.groups) {
      if (other === group || other.mean.length !== group.mean.length) continue;
      const over = dot(group.mean, other.mean) - samePersonFrom(Math.max(group.faces.length, other.faces.length));
      if (over < -TIE || apart(group, other)) continue;
      rivals.push([other, over]);
      if (over >= 0 && over > margin && linked(group, other)) {
        best = other;
        margin = over;
      }
    }
    if (!best) return undefined;
    const winner = best;
    const tie = rivals.some(([other, over]) => other !== winner && Math.abs(over - margin) < TIE && dot(other.mean, winner.mean) < TWO_PEOPLE);
    return tie ? undefined : winner;
  }
}

/** Two faces in the picture at once are two people, and so are, as far as we know, two of a segment without their times. */
function apart(a: Group, b: Group): boolean {
  return a.faces.some((x) =>
    b.faces.some(
      (y) =>
        (x.slot === y.slot && !(x.seen && y.seen && (x.seen[1] < y.seen[0] || y.seen[1] < x.seen[0]))) ||
        (x.apartFrom !== undefined && (x.apartFrom === b.key || (x.apartFrom === y.apartFrom && x.apartFrom.startsWith(DISSOLVED)))) ||
        (y.apartFrom !== undefined && y.apartFrom === a.key),
    ),
  );
}

function linked(a: Group, b: Group): boolean {
  const [small, big] = a.faces.length < b.faces.length ? [a, b] : [b, a];
  return big.faces.filter((face) => dot(face.vec, small.mean) >= TWO_PEOPLE).length * 2 > big.faces.length;
}

/** The unit mean of unit vectors. */
export function meanOf(vectors: Float32Array[]): Float32Array {
  const sum = Float32Array.from(vectors[0]);
  for (const vec of vectors.slice(1)) for (let i = 0; i < sum.length; i++) sum[i] += vec[i];
  return normalize(sum);
}
