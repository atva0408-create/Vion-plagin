// What is known about the pictures of the enrolled people: who a face or a group of faces is probably, for the user to
// confirm, and which pictures do a person no good: one that is not like the others, or is more like somebody else.

import { samePersonFrom } from './unknown-groups.js';
import { dot, normalize } from './vectors.js';

export interface GalleryPicture {
  id: string;
  name: string;
  /** unit length */
  vec: Float32Array;
  /** how sure the points of the face were found, 0-1, when known */
  quality?: number;
}

/** `other`: more like another enrolled person, `unlike`: not like the person's other pictures, `unclear`: blurred, turned or covered. */
export type PictureNote = 'other' | 'unlike' | 'unclear';

export interface PictureReview {
  note: PictureNote;
  /** the person it is more like */
  like?: string;
}

/**
 * The mean of a person is compared, not picture by picture. Measured on the test recorder (2027-01-01, seven people, 120
 * pictures, each asked without itself): 82 were given to their person, none to another, and none was given to anybody
 * when its own person was left out. Of 64 faces named in events 59 came out the same and none as somebody else.
 */
const PROBABLY = 0.35;
const PROBABLY_LEAD = 0.1;
/** Less like the other pictures of the person than this: another person, or a picture nothing can be told from. */
const FITS = 0.2;
const MORE_LIKE = 0.3;
/** With fewer pictures there is no telling which of them is the odd one. */
const ENOUGH = 3;
/** The embedders read no face below this: of the faces between 0.7 and 0.8 one in a hundred is found again. */
export const READABLE = 0.8;

interface Person {
  name: string;
  pictures: GalleryPicture[];
  /** the pictures that belong together: one of somebody else does not pull the mean away from the person */
  core: Set<GalleryPicture>;
  sum: Float32Array;
  /** unit length */
  mean: Float32Array;
}

export class Gallery {
  private readonly people: Person[];

  /** Pictures of one model. */
  constructor(pictures: GalleryPicture[]) {
    const byName = new Map<string, GalleryPicture[]>();
    const size = pictures[0]?.vec.length;
    for (const picture of pictures) {
      if (picture.vec.length !== size) continue;
      const list = byName.get(picture.name);
      if (list) list.push(picture);
      else byName.set(picture.name, [picture]);
    }
    this.people = [...byName].map(([name, list]) => {
      const core = belonging(list);
      const sum = sumOf(core);
      return { name, pictures: list, core, sum, mean: normalize(sum) };
    });
  }

  /** Whom a face or the mean of `faces` faces is probably, or nobody when it is not clear. */
  public probably(vec: Float32Array, faces = 1): { name: string; score: number } | undefined {
    const [first, second] = this.people
      .filter((person) => person.mean.length === vec.length)
      .map((person) => ({ person, score: dot(vec, person.mean) }))
      .sort((a, b) => b.score - a.score);
    if (!first) return undefined;
    const bar = first.person.core.size >= ENOUGH ? PROBABLY : samePersonFrom(Math.max(faces, first.person.core.size));
    if (first.score < bar || (second && first.score - second.score < PROBABLY_LEAD)) return undefined;
    return { name: first.person.name, score: Math.round(first.score * 1000) / 1000 };
  }

  /** The pictures to look at, by their id. */
  public review(): Map<string, PictureReview> {
    const found = new Map<string, PictureReview>();
    for (const person of this.people) {
      for (const picture of person.pictures) {
        const review = this.reviewPicture(person, picture);
        if (review) found.set(picture.id, review);
      }
    }
    return found;
  }

  private reviewPicture(person: Person, picture: GalleryPicture): PictureReview | undefined {
    const alone = person.pictures.length === 1;
    const own = alone ? 1 : fit(picture, person.core, person.sum);
    let other: Person | undefined;
    let score = MORE_LIKE;
    for (const candidate of this.people) {
      if (candidate === person || candidate.core.size < ENOUGH) continue;
      const likeness = dot(picture.vec, candidate.mean);
      if (likeness >= score && likeness > own) {
        other = candidate;
        score = likeness;
      }
    }
    if (other && !alone) return { note: 'other', like: other.name };
    if (picture.quality !== undefined && picture.quality < READABLE) return { note: 'unclear' };
    return person.pictures.length >= ENOUGH && own < FITS ? { note: 'unlike' } : undefined;
  }
}

function belonging(pictures: GalleryPicture[]): Set<GalleryPicture> {
  let kept = new Set(pictures);
  while (kept.size >= ENOUGH) {
    const sum = sumOf(kept);
    const fits = new Set([...kept].filter((picture) => fit(picture, kept, sum) >= FITS));
    if (fits.size === kept.size || fits.size < 2) break;
    kept = fits;
  }
  return kept;
}

/** How much a picture is like the mean of the others. */
function fit(picture: GalleryPicture, among: Set<GalleryPicture>, sum: Float32Array): number {
  if (!among.has(picture)) return dot(picture.vec, normalize(sum));
  return among.size > 1 ? dot(picture.vec, normalize(sum.map((value, i) => value - picture.vec[i]))) : 1;
}

function sumOf(pictures: Iterable<GalleryPicture>): Float32Array {
  let sum: Float32Array | undefined;
  for (const { vec } of pictures) {
    if (!sum) sum = Float32Array.from(vec);
    else for (let i = 0; i < sum.length; i++) sum[i] += vec[i];
  }
  return sum ?? new Float32Array(0);
}
