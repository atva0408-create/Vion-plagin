// The words of a search against the words of the event descriptions: «мужчину в чёрной куртке» finds «Мужчина, тёмная
// куртка», and puts it above every other event with a man in it. SQLite's full-text index picks the candidates by the
// beginnings of words; what a candidate really says is told here, word by word, so its score is the share of the search
// it answers and not its place in the list (the best of the found used to be 1.0, one common word in it or all).

const VOWELS = 'аеиоуыэюя';
const longest = (list: string) => list.split(' ').sort((a, b) => b.length - a.length);

const GERUND_1 = longest('в вши вшись');
const GERUND_2 = longest('ив ивши ившись ыв ывши ывшись');
const ADJECTIVE = longest('ее ие ые ое ими ыми ей ий ый ой ем им ым ом его ого ему ому их ых ую юю ая яя ою ею');
const PARTICIPLE_1 = longest('ем нн вш ющ щ');
const PARTICIPLE_2 = longest('ивш ывш ующ');
const VERB_1 = longest('ла на ете йте ли й л ем н ло но ет ют ны ть ешь нно');
const VERB_2 = longest('ила ыла ена ейте уйте ите или ыли ей уй ил ыл им ым ен ило ыло ено ят ует уют ит ыт ены ить ыть ишь ую ю');
const NOUN = longest('а ев ов ие ье е иями ями ами еи ии и ией ей ой ий й иям ям ием ем ам ом о у ах иях ях ы ь ию ью ю ия ья я');

const ending = (word: string, list: string[]) => list.find((suffix) => word.endsWith(suffix));
/** The same for the endings that count only after «а» or «я». */
const endingAfterA = (word: string, list: string[]) => list.find((suffix) => word.endsWith(suffix) && /[ая]$/.test(word.slice(0, word.length - suffix.length)));

/** The Snowball stemmer of Russian; «ё» is written «е» before it. */
function stemRussian(word: string): string {
  let first = 0;
  while (first < word.length && !VOWELS.includes(word[first])) first++;
  if (first >= word.length) return word;
  const head = word.slice(0, first + 1);
  let rest = word.slice(first + 1);
  const cut = (suffix: string | undefined) => {
    if (suffix) rest = rest.slice(0, rest.length - suffix.length);
    return !!suffix;
  };
  // «а/я» before an ending may be the very vowel the rest begins after
  const afterA = (list: string[]) => {
    const suffix = endingAfterA(head + rest, list);
    return suffix && suffix.length <= rest.length ? suffix : undefined;
  };
  if (!cut(ending(rest, GERUND_2)) && !cut(afterA(GERUND_1))) {
    cut(ending(rest, ['ся', 'сь']));
    if (cut(ending(rest, ADJECTIVE))) {
      if (!cut(ending(rest, PARTICIPLE_2))) cut(afterA(PARTICIPLE_1));
    } else if (!cut(ending(rest, VERB_2)) && !cut(afterA(VERB_1))) {
      cut(ending(rest, NOUN));
    }
  }
  cut(ending(rest, ['и']));
  if (/[^аеиоуыэюя][аеиоуыэюя]+[^аеиоуыэюя].*ость?$/.test(rest)) cut(ending(rest, ['ость', 'ост']));
  cut(ending(rest, ['ейше', 'ейш']));
  if (rest.endsWith('нн')) rest = rest.slice(0, -1);
  else cut(ending(rest, ['ь']));
  return head + rest;
}

/** English and German words: one ending off, both of a search and of a description, so they meet. */
function stemLatin(word: string): string {
  const suffix = ending(word, longest('ing ed es en er em e s'));
  return suffix && word.length - suffix.length >= 3 ? word.slice(0, word.length - suffix.length) : word;
}

const FLEETING = /([бвгджзклмнпрстфхцчшщ])[ое]к$/;

const stems = new Map<string, string>();

/** The stem two forms of a word share: «девушек» and «девушку», «ребёнок» and «ребёнка» too (the vowel that comes and goes). */
export function stemOf(word: string): string {
  let stem = stems.get(word);
  if (stem === undefined) {
    stem = /[а-я]/.test(word) ? stemRussian(word).replace(FLEETING, '$1к') : stemLatin(word);
    // the words of descriptions are few and repeat; a flood of others must not stay in memory
    if (stems.size > 20_000) stems.clear();
    stems.set(word, stem);
  }
  return stem;
}

export function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** Said in a question, said of nothing in a picture. */
const EMPTY = new Set(
  (
    'а без был была были было в вот все всех где да для до его ее ей если есть еще же за и из или им их к как какая какие какой какую когда ко ' +
    'кого кто ли меня мне на над найди найти нам не него нее ней нет ни них но о об он она они от перед по под покажи показать после при про с ' +
    'со события событие та так там то того тоже той только тот ту тут у уже чем что чтобы эта эти это этот эту я ' +
    'a an and any are at been by did do does find for from had has have he her him his i in into is it its me my of on or out she show some that ' +
    'the their them there they this to was were what when where which who with you ' +
    'als am an auf aus bei das dem den der des die ein eine einem einen einer es finde hat im ist mit nach oder sich sie sind und uns vom von vor ' +
    'war waren was wer wie wo zeige zu zum zur'
  ).split(' '),
);

/** Words for the same thing: any of them answers any other. */
const SAME = [
  'курьер доставщик',
  'машина автомобиль авто автомашина тачка',
  'грузовик фура',
  'фургон микроавтобус минивэн',
  'велосипед велик',
  'мотоцикл мопед скутер мотороллер',
  'телефон смартфон мобильный мобильник',
  'посылка коробка',
  'ватрушка тюбинг',
  'рюкзак портфель ранец',
  'собака пес щенок',
  'кошка кот котенок котик',
  'компьютер комп ноутбук ноут пк',
  'беспорядок бардак',
  'разбросаны разбросано разбросан разбросана раскиданы раскидано раскидан раскидана',
  'шапка шапочка',
  'кепка бейсболка',
  'капюшон капюшоне',
  'мужчина мужик парень',
  'женщина девушка',
  'ребенок дети детей детьми детям детях малыш мальчик девочка школьник',
  'человек люди людей людьми людям людях прохожий персона',
  'нести несет нес несла несли несут тащит тащил держит держал держала держат руках',
  'идти идет шел шла шли идут проходит прошел прошла проходят',
  'входит вошел вошла вошли входят заходит зашел зашла зашли',
  'выходит вышел вышла вышли выходят',
  'стоит стоял стояла стояли стоят',
  'сидит сидел сидела сидели сидят',
  'бежит бежал бежала бежали бегут бегает',
  'едет ехал ехала едут проезжает проехал проехала',
  'курит курил курила курят',
  'драка дерется дерутся дрался дрались',
  'падает упал упала упали падают',
  'спит спал спала спали спят спать спящий спящая уснул уснула заснул заснула',
  'лежит лежал лежала лежали лежат лежа лежащий лежащая',
  'courier deliveryman postman',
  'car vehicle auto automobile',
  'truck lorry',
  'bike bicycle',
  'parcel package box',
  'phone smartphone',
  'computer laptop notebook pc',
  'sleeping sleeps slept asleep',
  'lying lies',
  'man men guy',
  'woman women lady',
  'child children kid kids boy girl',
  'person people someone',
  'auto wagen fahrzeug pkw',
  'paket karton päckchen',
  'fahrrad rad',
  'handy smartphone telefon',
  'computer rechner laptop notebook pc',
  'schläft schlief schlafen schlafend',
  'liegt lag liegen liegend',
  'mann männer',
  'frau frauen',
  'kind kinder junge mädchen',
  'person personen mensch menschen leute',
].map((line) => line.split(' '));

/** What one takes for the other in a picture: counts, but less than the word itself. */
const NEAR = [
  'черный темный',
  'белый светлый',
  'серый серебристый',
  'серый темный',
  'синий голубой',
  'красный бордовый',
  'оранжевый красный',
  'коричневый бежевый',
  'желтый оранжевый',
  'желтый бежевый',
  'куртка пуховик ветровка пальто плащ',
  'кофта свитер толстовка худи',
  'брюки штаны джинсы',
  'шапка кепка капюшон',
  'сумка пакет',
  'сумка рюкзак',
  'фургон грузовик',
  'подросток ребенок',
  'подросток парень',
  'подросток девушка',
  'ватрушка санки надувной круг',
  'лестница стремянка',
  // a picture shows who lies, the model seldom says «sleeps» of them
  'спит лежит',
  'беспорядок разбросаны',
  'компьютер монитор клавиатура',
  'кровать диван',
  'black dark',
  'white light bright',
  'gray grey silver',
  'blue navy',
  'jacket coat parka',
  'hoodie sweater sweatshirt',
  'trousers pants jeans',
  'hat cap beanie hood',
  'bag backpack',
  'van truck',
  'sleeping lying',
  'computer monitor keyboard',
  'bed sofa couch',
  'schwarz dunkel',
  'weiß hell',
  'grau silber',
  'jacke mantel anorak',
  'mütze kappe kapuze',
  'tasche rucksack tüte',
  'schläft liegt',
  'computer bildschirm tastatur',
  'bett sofa',
].map((line) => line.split(' '));

const AS_NEAR = 0.6;
const AS_UNTOLD = 0.5;
/** Under the page's threshold (50 %) alone: the picture or the other words have to speak for it too. */
const AS_HARDLY = 0.4;

/**
 * A search for a person is answered by any of the kinds; a search for a man by «a person» only in part: it was not
 * told. Of a courier or a dog it is told next to nothing: most people are no couriers, and «курьер» showed everybody
 * (500 events of a home where no description had one).
 */
const SOMEONE: { any: string; kinds: string[]; untold: number }[] = [
  { any: 'человек', kinds: ['мужчина', 'женщина', 'ребенок', 'подросток'], untold: AS_UNTOLD },
  { any: 'человек', kinds: ['курьер'], untold: AS_HARDLY },
  { any: 'животное', kinds: ['кошка', 'собака'], untold: AS_HARDLY },
  { any: 'person', kinds: ['man', 'woman', 'child', 'mann', 'frau', 'kind'], untold: AS_UNTOLD },
  { any: 'person', kinds: ['courier'], untold: AS_HARDLY },
  { any: 'animal', kinds: ['cat', 'dog'], untold: AS_HARDLY },
  { any: 'tier', kinds: ['katze', 'hund'], untold: AS_HARDLY },
];

/** What is told of a thing says less than the thing: «чёрная машина» is a car first, a black jacket is no answer to it. */
const TOLD_OF = new Set(
  (
    'черный темный белый светлый серый серебристый синий голубой красный бордовый оранжевый желтый зеленый коричневый бежевый розовый ' +
    'фиолетовый большой маленький ' +
    'несет держит идет входит выходит стоит сидит лежит спит бежит едет падает ' +
    'black dark white light bright gray grey silver blue navy red orange yellow green brown beige pink purple big small ' +
    'carrying holding walking standing sitting lying sleeping running ' +
    'schwarz dunkel weiß hell grau silber blau rot orange gelb grün braun beige rosa lila groß klein trägt hält geht steht sitzt liegt schläft läuft'
  )
    .split(' ')
    .map(stemOf),
);
const TOLD_OF_WEIGHT = 0.6;

const synonyms = (() => {
  const same = new Map<string, Set<string>>();
  for (const group of SAME) {
    const set = new Set(group.map(stemOf));
    // a word of two groups («person», «auto») joins them
    for (const stem of [...set]) for (const other of same.get(stem) ?? []) set.add(other);
    for (const stem of set) same.set(stem, set);
  }
  const alike = (word: string) => same.get(stemOf(word)) ?? new Set([stemOf(word)]);
  const near = new Map<string, Map<string, number>>();
  const add = (from: string, to: string, worth: number) => {
    const known = near.get(from) ?? new Map<string, number>();
    known.set(to, Math.max(known.get(to) ?? 0, worth));
    near.set(from, known);
  };
  for (const group of NEAR) {
    for (const a of group) for (const b of group) if (a !== b) for (const x of alike(a)) for (const y of alike(b)) add(x, y, AS_NEAR);
  }
  /** the word for any of a sort by the stem of it and of each kind: «животное» for «кот» */
  const sorts = { any: new Map<string, string>(), kind: new Map<string, string>() };
  for (const { any, kinds, untold } of SOMEONE) {
    for (const x of alike(any)) sorts.any.set(x, any);
    for (const kind of kinds) {
      for (const y of alike(kind)) {
        sorts.kind.set(y, any);
        for (const x of alike(any)) {
          add(x, y, 1);
          add(y, x, untold);
        }
      }
    }
  }
  return { same, near, sorts };
})();

/** One word of a search: the stems that answer it, and how well. */
export interface Asked {
  word: string;
  stems: Map<string, number>;
  /** how much of the search it is, against the others */
  weight: number;
}

export function askedOf(text: string): Asked[] {
  const words = wordsOf(text);
  const telling = words.filter((word) => word.length > 1 && !EMPTY.has(word));
  const out = new Map<string, Asked>();
  for (const word of telling.length ? telling : words) {
    const stem = stemOf(word);
    const answers = new Map<string, number>();
    for (const [near, worth] of synonyms.near.get(stem) ?? []) answers.set(near, worth);
    for (const same of synonyms.same.get(stem) ?? []) answers.set(same, 1);
    answers.set(stem, 1);
    const told = TOLD_OF.has(stem) || [...(synonyms.same.get(stem) ?? [])].some((same) => TOLD_OF.has(same));
    out.set(stem, { word, stems: answers, weight: told ? TOLD_OF_WEIGHT : 1 });
  }
  return [...out.values()].slice(0, 12);
}

/** The beginnings the full-text index is asked for: it holds the words as written, with «ё» and with the fleeting vowel. */
function beginnings({ stems: answers }: Asked): string[] {
  const out = new Set<string>();
  for (const stem of answers.keys()) {
    const forms = [stem];
    if (/[бвгджзклмнпрстфхцчшщ]к$/.test(stem)) forms.push(`${stem.slice(0, -1)}ок`, `${stem.slice(0, -1)}ек`);
    for (const form of forms) {
      out.add(form);
      for (let i = form.indexOf('е'); i >= 0; i = form.indexOf('е', i + 1)) out.add(`${form.slice(0, i)}ё${form.slice(i + 1)}`);
    }
  }
  return [...out];
}

/** One word of a search as an expression of the full-text index; what it lets through too much `answered` leaves out. */
export const matchOf = (asked: Asked): string => `(${beginnings(asked).map((form) => `"${form}"*`).join(' OR ')})`;

/** Whether a word of a description is the one asked: the same stem, or a longer one of its kind («рюкзак» in «рюкзачок»). */
function worthOf(asked: Asked, stem: string): number {
  const exact = asked.stems.get(stem);
  if (exact !== undefined) return exact;
  let best = 0;
  for (const [known, worth] of asked.stems) {
    if (known.length >= 5 && worth > best && stem.length <= known.length + 3 && stem.startsWith(known)) best = worth;
  }
  return best;
}

/** Words this near in one line are said of one thing: «чёрная зимняя куртка». */
const TOGETHER = 3;
/** The part of the score that is for the words standing together: a white car and a black jacket are no black car. */
const TOGETHER_SHARE = 0.25;

/**
 * How much of the search a description answers, 0 to 1. `rarity`: how telling each word is by how many descriptions
 * have it (one they all have says little). Two words asked side by side count in full only when they are said so.
 */
export function answered(asked: Asked[], text: string, rarity?: number[]): number {
  if (!asked.length) return 0;
  const weights = asked.map((one, i) => one.weight * (rarity?.[i] ?? 1));
  const places: { at: number; worth: number; untold?: string }[][] = asked.map(() => []);
  // with «мужчина» in a description its «человек» is that one, not somebody untold; its «животное» may be a cat still
  const told = new Set<string>();
  let at = 0;
  for (const line of text.split(/[\n.;!?]+/)) {
    for (const word of wordsOf(line)) {
      if (EMPTY.has(word)) continue;
      const stem = stemOf(word);
      const kindOf = synonyms.sorts.kind.get(stem);
      if (kindOf) told.add(kindOf);
      asked.forEach((one, i) => {
        const worth = worthOf(one, stem);
        if (worth) places[i].push({ at, worth, untold: worth < 1 ? synonyms.sorts.any.get(stem) : undefined });
      });
      at++;
    }
    at += TOGETHER + 1; // the next line is about something else
  }
  if (told.size) for (let i = 0; i < places.length; i++) places[i] = places[i].filter((place) => !place.untold || !told.has(place.untold));
  let sum = 0;
  let of = 0;
  let pairs = 0;
  let together = 0;
  asked.forEach((_, i) => {
    of += weights[i];
    sum += weights[i] * Math.max(0, ...places[i].map((p) => p.worth));
    if (!i || !places[i].length || !places[i - 1].length) return;
    pairs++;
    const beside = places[i].filter((p) => places[i - 1].some((q) => Math.abs(q.at - p.at) <= TOGETHER));
    if (beside.length) together++;
  });
  const share = sum / of;
  return pairs ? share * (1 - TOGETHER_SHARE + (TOGETHER_SHARE * together) / pairs) : share;
}

let lastAsked: { text: string; asked: Asked[] } | undefined;

/** Whether a description says all the words of a search, in whatever form (the plain search of the event list). */
export function saysAll(query: string, text: string): boolean {
  if (lastAsked?.text !== query) lastAsked = { text: query, asked: askedOf(query) };
  const { asked } = lastAsked;
  if (!asked.length) return false;
  const said = [...new Set(wordsOf(text).map(stemOf))];
  return asked.every((one) => said.some((stem) => worthOf(one, stem) === 1));
}
