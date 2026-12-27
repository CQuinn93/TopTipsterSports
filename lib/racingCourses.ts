/** Racecourse catalog for competition setup (Ireland + Britain). */

export const IRISH_COURSES = [
  'Ballinrobe',
  'Bellewstown',
  'Clonmel',
  'Cork',
  'The Curragh',
  'Down Royal',
  'Downpatrick',
  'Dundalk',
  'Fairyhouse',
  'Galway',
  'Gowran Park',
  'Kilbeggan',
  'Killarney',
  'Laytown',
  'Leopardstown',
  'Limerick',
  'Listowel',
  'Naas',
  'Navan',
  'Punchestown',
  'Roscommon',
  'Sligo',
  'Thurles',
  'Tipperary',
  'Tramore',
  'Wexford',
].sort((a, b) => a.localeCompare(b));

export const ENGLAND_COURSES = [
  'Aintree',
  'Ascot',
  'Bath',
  'Beverley',
  'Brighton',
  'Carlisle',
  'Cartmel',
  'Catterick Bridge',
  'Chelmsford City',
  'Cheltenham',
  'Chester',
  'Doncaster',
  'Epsom Downs',
  'Exeter',
  'Fakenham',
  'Fontwell Park',
  'Goodwood',
  'Yarmouth',
  'Haydock Park',
  'Hereford',
  'Hexham',
  'Huntingdon',
  'Kempton Park',
  'Leicester',
  'Lingfield Park',
  'Ludlow',
  'Market Rasen',
  'Newbury',
  'Newcastle',
  'Newmarket',
  'Newton Abbot',
  'Nottingham',
  'Plumpton',
  'Pontefract',
  'Redcar',
  'Ripon',
  'Salisbury',
  'Sandown Park',
  'Sedgefield',
  'Southwell',
  'Stratford-on-Avon',
  'Taunton',
  'Thirsk',
  'Uttoxeter',
  'Warwick',
  'Wetherby',
  'Wincanton',
  'Windsor',
  'Wolverhampton',
  'Worcester',
  'York',
].sort((a, b) => a.localeCompare(b));

export const RACING_COURSES = [...IRISH_COURSES, ...ENGLAND_COURSES];

export type RacingCourseRegion = 'all' | 'ireland' | 'england';

/** Canonical display / catalog name for a racecourse (API aliases → app name). */
export function displayRacingCourseName(course: string | null | undefined): string {
  const raw = (course ?? '').trim();
  if (!raw) return '';
  if (/^great\s+yarmouth$/i.test(raw)) return 'Yarmouth';
  return raw;
}

/** True when API/DB course names refer to the same meeting venue. */
export function racingCoursesMatch(a: string, b: string): boolean {
  const left = displayRacingCourseName(a).toLowerCase();
  const right = displayRacingCourseName(b).toLowerCase();
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
}

/** "Ascot", "Ascot & Cork", "Ascot, Cork & Naas". */
export function formatCourseList(courses: string[]): string {
  const names = [...new Set(courses.map((c) => displayRacingCourseName(c)).filter(Boolean))];
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
}

/** Group a race day's races by meeting: meetings by first race time, races by time. */
export function groupRacesByCourse<T extends { course?: string; scheduledTimeUtc: string }>(
  races: T[]
): { course: string; races: T[] }[] {
  const byCourse = new Map<string, T[]>();
  for (const race of [...races].sort((a, b) => a.scheduledTimeUtc.localeCompare(b.scheduledTimeUtc))) {
    const course = race.course ?? '';
    const list = byCourse.get(course);
    if (list) list.push(race);
    else byCourse.set(course, [race]);
  }
  return [...byCourse].map(([course, list]) => ({ course, races: list }));
}

export function coursesForRegion(region: RacingCourseRegion): string[] {
  if (region === 'ireland') return IRISH_COURSES;
  if (region === 'england') return ENGLAND_COURSES;
  return RACING_COURSES;
}

/** Festival end date from start + length in days (inclusive). */
export function festivalEndDateFromStart(startYmd: string, dayCount: number): string {
  const days = Math.max(1, Math.floor(dayCount));
  const d = new Date(`${startYmd}T12:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return startYmd;
  d.setUTCDate(d.getUTCDate() + (days - 1));
  return d.toISOString().slice(0, 10);
}
