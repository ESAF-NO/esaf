import {
  schema,
  type AccessRequestStatus,
  type Db,
  type EmailStatus,
  type MemberRole,
} from '@esaf/db'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { accessLevel, assertCan, assertMember, type Viewer } from './access.ts'
import { EmailError, type Mailer } from './email.ts'
import { emailKindAvailable } from './email-switch.ts'
import { welcomeEmail } from './email-templates.ts'
import { AccessDeniedError, DomainError } from './errors.ts'
import { ensurePersonForVerifiedUser, linkAccountInTx, normalizeEmail, type Tx } from './members.ts'
import { notifyMemberApproved } from './notifications.ts'
import { normalizeLinkedinUrl } from './profiles.ts'
import { normalizePersonName } from './validation.ts'

const {
  accessRequest,
  auditEvent,
  cohort,
  emailLog,
  membership,
  notification,
  person,
  personCohort,
  personEmail,
  user,
} = schema
const welcomed = alias(person, 'welcomed')
const sender = alias(person, 'sender')

/**
 * Tilgang til ESAF krever at en admin godkjenner en forespørsel. Ingenting skjer
 * automatisk, heller ikke for dem som står i kullisten:
 *
 * 1. Kontoen bekrefter e-postadressen (beviser at personen leser den innboksen).
 * 2. Personen forteller hvem de er. Står kontoens adresse på en profil fra
 *    kullisten, kan de velge den. Andres profiler vises aldri for søkere.
 * 3. En admin ser hva som er bevist og godkjenner eller avslår. Bekreftet
 *    adresse fra lista er et sterkt tegn. Navn, kull, telefon og LinkedIn kan
 *    hvem som helst med lista skrive inn, så de er bare til hjelp.
 */

/** En profil fra kullisten. */
export type ProfileRef = { personId: string; fullName: string; years: number[] }

export type AccessState = {
  email: string
  /** Profilen med kontoens e-postadresse som ingen har tatt i bruk, hvis den finnes. */
  match: ProfileRef | null
  request: {
    status: AccessRequestStatus
    fullName: string
    graduationYear: number | null
    linkedinUrl: string | null
    note: string | null
    profile: ProfileRef | null
    createdAt: Date
  } | null
}

/** Innlogget med bekreftet e-post, uansett medlemskap. */
function assertVerified(
  viewer: Viewer,
): asserts viewer is NonNullable<Viewer> & { personId: string } {
  if (!viewer) throw new AccessDeniedError('unauthenticated')
  if (!viewer.emailVerified || !viewer.personId) throw new AccessDeniedError('not_member')
}

async function accountEmail(db: Db | Tx, userId: string) {
  const [account] = await db.select({ email: user.email }).from(user).where(eq(user.id, userId))
  return normalizeEmail(account!.email)
}

/** Profiler som har adressen i kullisten og ikke er tatt i bruk. */
async function profilesWithEmail(db: Db | Tx, email: string) {
  const rows = await db
    .select({ id: person.id })
    .from(personEmail)
    .innerJoin(person, eq(person.id, personEmail.personId))
    .where(and(eq(personEmail.email, email), isNull(person.userId)))
  return rows.map((r) => r.id)
}

async function profileRefs(db: Db | Tx, ids: string[]) {
  const unique = [...new Set(ids)]
  if (!unique.length)
    return new Map<
      string,
      ProfileRef & { claimed: boolean; phone: string | null; phoneHidden: boolean }
    >()
  const [people, years] = await Promise.all([
    db
      .select({
        personId: person.id,
        fullName: person.fullName,
        userId: person.userId,
        phone: person.phone,
        phoneVisible: person.phoneVisible,
      })
      .from(person)
      .where(inArray(person.id, unique)),
    db
      .select({ personId: personCohort.personId, year: cohort.graduationYear })
      .from(personCohort)
      .innerJoin(cohort, eq(cohort.id, personCohort.cohortId))
      .where(inArray(personCohort.personId, unique)),
  ])
  return new Map(
    people.map((p) => [
      p.personId,
      {
        personId: p.personId,
        fullName: p.fullName,
        years: years
          .filter((y) => y.personId === p.personId)
          .map((y) => y.year)
          .sort(),
        claimed: p.userId !== null,
        phone: p.phone,
        phoneHidden: p.phone !== null && !p.phoneVisible,
      },
    ]),
  )
}

const publicRef = (ref: ProfileRef | undefined): ProfileRef | null =>
  ref ? { personId: ref.personId, fullName: ref.fullName, years: ref.years } : null

/**
 * E-posttjenester der adressen tilhører personen så lenge kontoen finnes, og
 * NTNU, som ikke gir bort gamle adresser. Alt annet er et domene noen eier og kan
 * miste.
 */
const SHARED_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'outlook.no',
  'hotmail.com',
  'hotmail.no',
  'live.com',
  'live.no',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'yahoo.com',
  'yahoo.no',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'online.no',
  'aol.com',
  'gmx.com',
  'gmx.net',
  'ntnu.no',
  'stud.ntnu.no',
])

/** Domenet i adressen, eller null når det er en kjent e-posttjeneste. */
export function ownDomain(email: string): string | null {
  const domain = email.split('@').at(-1)?.toLowerCase() ?? ''
  return domain && !SHARED_EMAIL_DOMAINS.has(domain) ? domain : null
}

/**
 * Tømmer IP, land og User-Agent på forespørsler som ble behandlet for mer enn
 * `ORIGIN_RETENTION_DAYS` dager siden. Da er de ikke lenger til hjelp for admin.
 */
export async function pruneAccessRequestOrigins(db: Db, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - ORIGIN_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  const cleared = await db
    .update(accessRequest)
    .set({ ipAddress: null, country: null, userAgent: null })
    .where(
      and(
        ne(accessRequest.status, 'open'),
        lt(accessRequest.decidedAt, cutoff),
        or(
          isNotNull(accessRequest.ipAddress),
          isNotNull(accessRequest.country),
          isNotNull(accessRequest.userAgent),
        ),
      ),
    )
    .returning({ id: accessRequest.id })
  return cleared.length
}

/** Hvor langt den innloggede har kommet. Viser bare profilen som hører til kontoens egen adresse. */
export async function getAccessState(db: Db, viewer: Viewer): Promise<AccessState> {
  assertVerified(viewer)
  const email = await accountEmail(db, viewer.userId)
  const [[request], matches] = await Promise.all([
    db.select().from(accessRequest).where(eq(accessRequest.userId, viewer.userId)),
    profilesWithEmail(db, email),
  ])
  const refs = await profileRefs(db, [
    ...matches.slice(0, 1),
    ...(request?.profilePersonId ? [request.profilePersonId] : []),
  ])
  return {
    email,
    match: publicRef(refs.get(matches[0] ?? '')),
    request: request
      ? {
          status: request.status,
          fullName: request.fullName,
          graduationYear: request.graduationYear,
          linkedinUrl: request.linkedinUrl,
          note: request.note,
          profile: publicRef(refs.get(request.profilePersonId ?? '')),
          createdAt: request.createdAt,
        }
      : null,
  }
}

const optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Maks ${max} tegn.`)
    .transform((v) => (v === '' ? null : v))

export const accessRequestInput = z.object({
  /** Profilen personen sier er dem. Må ha kontoens egen e-postadresse. */
  profilePersonId: z.uuid().nullable(),
  fullName: z.string().trim().min(2, 'Skriv inn fullt navn.').max(120, 'Maks 120 tegn.'),
  graduationYear: z.number().int().min(1990).max(2100).nullable(),
  linkedinUrl: optional(300).transform((v, ctx) => {
    if (v === null) return null
    const url = normalizeLinkedinUrl(v)
    if (!url) {
      ctx.addIssue({ code: 'custom', message: 'Må være en lenke til en LinkedIn-profil.' })
      return z.NEVER
    }
    return url
  }),
  note: optional(500),
})

export type AccessRequestInput = z.input<typeof accessRequestInput>

/**
 * Hvor forespørselen ble sendt fra, slik serveren så den. Settes av appen ut fra
 * forespørselen, aldri fra det søkeren skriver.
 */
export type RequestOrigin = {
  /** Klientens IP-adresse. */
  ipAddress: string | null
  /** Landet Cloudflare slår opp for adressen (`CF-IPCountry`). `T1` betyr Tor. */
  country: string | null
  /** Nettleserens User-Agent. */
  userAgent: string | null
}

/** Så lenge etter at en forespørsel er behandlet beholdes IP, land og User-Agent. */
export const ORIGIN_RETENTION_DAYS = 90

/** Rydder opphavet før det lagres: Cloudflare bruker `XX` for ukjent land. */
function cleanOrigin(origin: RequestOrigin | undefined) {
  if (!origin) return {}
  const country = origin.country?.trim().toUpperCase() ?? ''
  return {
    ipAddress: origin.ipAddress?.trim().slice(0, 64) || null,
    country: /^[A-Z][A-Z0-9]$/.test(country) && country !== 'XX' ? country : null,
    userAgent: origin.userAgent?.trim().slice(0, 500) || null,
  }
}

/** Sender eller oppdaterer forespørselen om tilgang. */
export async function submitAccessRequest(
  db: Db,
  viewer: Viewer,
  input: AccessRequestInput,
  origin?: RequestOrigin,
): Promise<void> {
  assertVerified(viewer)
  if (accessLevel(viewer) !== 'pending') throw new DomainError('Du har allerede tilgang.')
  const parsed = accessRequestInput.safeParse(input)
  if (!parsed.success) throw new DomainError(parsed.error.issues[0]?.message ?? 'Ugyldige felt.')
  const data = parsed.data
  const email = await accountEmail(db, viewer.userId)
  if (
    data.profilePersonId &&
    !(await profilesWithEmail(db, email)).includes(data.profilePersonId)
  ) {
    throw new DomainError(
      'Du kan bare velge profilen som har e-postadressen din. Står du i lista med en annen adresse, finner styret deg.',
    )
  }

  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ status: accessRequest.status })
      .from(accessRequest)
      .where(eq(accessRequest.userId, viewer.userId))
      .for('update')
    if (existing?.status === 'rejected') {
      throw new DomainError(
        'Forespørselen din er avslått. Ta kontakt med ESAF-styret om du mener det er feil.',
      )
    }
    if (existing?.status === 'approved') throw new DomainError('Du har allerede tilgang.')
    // Sendes forespørselen på nytt, er det det siste opphavet admin trenger å se.
    const values = { ...data, ...cleanOrigin(origin) }
    await tx
      .insert(accessRequest)
      .values({ userId: viewer.userId, ...values })
      .onConflictDoUpdate({ target: accessRequest.userId, set: values })
    await tx.update(person).set({ fullName: data.fullName }).where(eq(person.id, viewer.personId))
    await tx.insert(auditEvent).values({
      actorPersonId: viewer.personId,
      action: 'access.request',
      subjectPersonId: viewer.personId,
      details: { profilePersonId: data.profilePersonId },
    })
  })
}

/** En profil fra kullisten slik admin ser den når en forespørsel vurderes. */
export type CandidateProfile = ProfileRef & {
  claimed: boolean
  /**
   * Fra telefonlista, så admin kan ringe og sjekke at det er personen selv.
   * Admin ser nummeret også når det er skjult for medlemmer (`phoneHidden`).
   */
  phone: string | null
  phoneHidden: boolean
}

/** Et forslag til hvem søkeren er i kullisten. */
export type SuggestedProfile = CandidateProfile & {
  /**
   * Samme navn (det ene navnet har alle ordene i det andre, som «Ola Nordmann» og
   * «Ola Johan Nordmann») i oppgitt kull eller et nabokull, eller der kull mangler.
   * Da er det nesten sikkert samme person, og å godkjenne som ny person lager et
   * duplikat. `decideAccessRequest` krever da `newPerson: true`.
   */
  likely: boolean
}

export type AccessRequestView = {
  id: string
  status: AccessRequestStatus
  createdAt: Date
  decidedAt: Date | null
  fullName: string
  graduationYear: number | null
  linkedinUrl: string | null
  note: string | null
  /** Kontoens bekreftede e-postadresse. */
  email: string
  /** Profilen personen sier er dem. */
  profile: CandidateProfile | null
  /**
   * Sterk: den bekreftede adressen stod på den valgte profilen i kullisten. Sant
   * også etter godkjenning, for kilden sier om adressen kom fra lista eller fra
   * registreringen (godkjenning flytter registreringsadressen til profilen).
   */
  emailOnProfile: boolean
  /** Profiler med likt navn (sannsynlige og samme kull først), når personen ikke fant seg selv. */
  suggestions: SuggestedProfile[]
  /**
   * Domenet i adressen når det ikke er en kjent e-posttjeneste (Gmail, Outlook og
   * lignende) eller NTNU. Et firmadomene kan gå ut og bli kjøpt av andre, som da
   * kan lage adressen fra kullisten selv. Null for kjente tjenester.
   */
  ownDomain: string | null
  /** Hvor forespørselen sist ble sendt fra. Null-felt når det ikke er kjent eller er ryddet bort. */
  origin: RequestOrigin & {
    /** Andre forespørsler fra samme IP-adresse, nyeste først (høyst fem). */
    sameIp: { fullName: string; email: string; status: AccessRequestStatus }[]
  }
  /**
   * Profilen admin nesten sikkert skal koble til: den personen valgte selv, eller
   * det eneste sannsynlige forslaget (`likely`) i kullet personen oppga. Null når
   * det ikke er noe klart valg, og admin må velge selv.
   */
  recommendedPersonId: string | null
  /**
   * For godkjente: den siste velkomsten på e-post («Du er med i ESAF») og hvordan
   * det gikk, eller null om ingen er sendt (e-postloggen begynte 3. november 2026).
   */
  welcomeEmail: {
    status: EmailStatus
    at: Date
    /** Admin som sendte den for hånd. Null når den ble sendt automatisk. */
    by: string | null
  } | null
  /**
   * Nettopp godkjent, og den automatiske velkomsten er på vei: e-postjobben går
   * hvert minutt. Admin skal ikke sende den selv imens, da får personen to.
   */
  welcomePending: boolean
}

/** Så lenge venter vi på den automatiske velkomsten før admin får sende den selv. */
export const WELCOME_PENDING_MS = 5 * 60 * 1000

/** Ordene i et navn uten aksenter og tegn, så «Müller» treffer «Muller» og «Espen A.» treffer «Espen». */
const words = (s: string) =>
  normalizePersonName(s)
    .split(' ')
    .filter((w) => w.length > 1)

/** Alle ordene i det korteste navnet står i det lengste, og det er minst to av dem. */
function sameName(a: string[], b: string[]) {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return short.length >= 2 && short.every((w) => long.includes(w))
}

/** Kullene passer: samme kull eller et nabokull, eller kull mangler på en av sidene. */
const cohortFits = (year: number | null, years: number[]) =>
  year === null || !years.length || years.some((y) => Math.abs(y - year) <= 1)

type NameCandidate = { id: string; sameName: boolean }

/**
 * Profiler uten konto med navn som ligner: alle med samme navn, og ellers de med
 * flest ord felles, til sammen minst åtte. Regnes ut her, ikke i SQL, så «Müller»
 * også treffer «Muller».
 */
function nameCandidates(
  fullName: string,
  unclaimed: { id: string; fullName: string }[],
): NameCandidate[] {
  const wanted = words(fullName)
  if (!wanted.length) return []
  return unclaimed
    .map((p) => {
      const have = words(p.fullName)
      return {
        id: p.id,
        score: wanted.filter((w) => have.includes(w)).length,
        sameName: sameName(wanted, have),
      }
    })
    .filter((p) => p.score >= Math.min(2, wanted.length))
    .sort((a, b) => Number(b.sameName) - Number(a.sameName) || b.score - a.score)
    .filter((p, i) => p.sameName || i < 8)
    .map(({ id, sameName }) => ({ id, sameName }))
}

const unclaimedNames = (db: Db | Tx) =>
  db.select({ id: person.id, fullName: person.fullName }).from(person).where(isNull(person.userId))

/**
 * Profiler uten konto som nesten sikkert er søkeren: den søkeren selv valgte, og
 * de med samme navn i et kull som passer. Å godkjenne som ny person lager da et
 * duplikat.
 */
async function likelyProfiles(db: Db | Tx, request: RequestRow): Promise<ProfileRef[]> {
  const unclaimed = await unclaimedNames(db)
  const ids = nameCandidates(request.fullName, unclaimed)
    .filter((c) => c.sameName)
    .map((c) => c.id)
  const chosen = request.profilePersonId
  if (chosen && unclaimed.some((p) => p.id === chosen)) ids.unshift(chosen)
  const refs = await profileRefs(db, ids)
  return [...refs.values()]
    .filter((r) => r.personId === chosen || cohortFits(request.graduationYear, r.years))
    .map((r) => publicRef(r)!)
}

/** Forespørsler til admin, med det som er bevist og forslag til hvem det kan være. */
export async function listAccessRequests(
  db: Db,
  viewer: Viewer,
  status: AccessRequestStatus = 'open',
): Promise<AccessRequestView[]> {
  assertCan(viewer, 'members.review')
  const rows = await db
    .select({ request: accessRequest, email: user.email })
    .from(accessRequest)
    .innerJoin(user, eq(user.id, accessRequest.userId))
    .where(eq(accessRequest.status, status))
    .orderBy(status === 'open' ? asc(accessRequest.createdAt) : desc(accessRequest.decidedAt))
    .limit(100)
  if (!rows.length) return []

  const unclaimed = rows.some((r) => !r.request.profilePersonId) ? await unclaimedNames(db) : []
  const candidatesOf = new Map<string, NameCandidate[]>()
  for (const { request } of rows) {
    if (request.profilePersonId) continue
    candidatesOf.set(request.id, nameCandidates(request.fullName, unclaimed))
  }

  const chosen = rows.flatMap((r) => (r.request.profilePersonId ? [r.request.profilePersonId] : []))
  const [refs, onProfile] = await Promise.all([
    profileRefs(db, [
      ...chosen,
      ...[...candidatesOf.values()].flatMap((list) => list.map((c) => c.id)),
    ]),
    chosen.length
      ? db
          .select({ email: personEmail.email, personId: personEmail.personId })
          .from(personEmail)
          .where(and(inArray(personEmail.personId, chosen), ne(personEmail.source, 'signup')))
      : [],
  ])

  // Den siste velkomsten til hver godkjent: kontoen er nå koblet til profilen sin.
  const approvedUsers = rows
    .filter((r) => r.request.status === 'approved')
    .map((r) => r.request.userId)
  const welcomes = approvedUsers.length
    ? await db
        .selectDistinctOn([person.userId], {
          userId: person.userId,
          status: emailLog.status,
          at: emailLog.createdAt,
        })
        .from(emailLog)
        .innerJoin(person, eq(person.id, emailLog.personId))
        .where(and(eq(emailLog.kind, 'welcome'), inArray(person.userId, approvedUsers)))
        .orderBy(person.userId, desc(emailLog.createdAt))
    : []
  // Velkomster sendt for hånd står i revisjonsloggen med hvem som sendte dem.
  const manual = welcomes.length
    ? await db
        .selectDistinctOn([welcomed.userId], {
          userId: welcomed.userId,
          at: auditEvent.createdAt,
          by: sender.fullName,
        })
        .from(auditEvent)
        .innerJoin(welcomed, eq(welcomed.id, auditEvent.subjectPersonId))
        .leftJoin(sender, eq(sender.id, auditEvent.actorPersonId))
        .where(
          and(
            eq(auditEvent.action, 'email.welcome'),
            inArray(
              welcomed.userId,
              welcomes.map((w) => w.userId!),
            ),
          ),
        )
        .orderBy(welcomed.userId, desc(auditEvent.createdAt))
    : []
  const manualOf = new Map(manual.map((m) => [m.userId, m]))
  const welcomeOf = new Map(
    welcomes.map((w) => {
      const m = manualOf.get(w.userId)
      // Samme sending: loggen skrives rett etter e-posten.
      const byHand = m && Math.abs(m.at.getTime() - w.at.getTime()) < 60_000
      return [w.userId, { status: w.status, at: w.at, by: byHand ? m.by : null }]
    }),
  )

  // Nettopp godkjente uten velkomst: er den i køen, og kan e-postjobben sende den nå?
  const recent = new Date(Date.now() - WELCOME_PENDING_MS)
  const waiting = rows
    .filter(
      (r) =>
        r.request.status === 'approved' &&
        r.request.decidedAt &&
        r.request.decidedAt > recent &&
        !welcomeOf.has(r.request.userId),
    )
    .map((r) => r.request.userId)
  const queued =
    waiting.length && (await emailKindAvailable(db, 'welcome'))
      ? await db
          .select({ userId: person.userId, payload: notification.payload })
          .from(notification)
          .innerJoin(person, eq(person.id, notification.recipientPersonId))
          .where(
            and(
              eq(notification.type, 'welcome'),
              isNull(notification.emailedAt),
              isNull(notification.readAt),
              inArray(person.userId, waiting),
            ),
          )
      : []
  const welcomeQueued = new Set(queued.filter((q) => q.payload.emailWelcome).map((q) => q.userId))

  // Flere forespørsler fra samme adresse kan være én person med flere kontoer.
  const ips = [...new Set(rows.flatMap((r) => (r.request.ipAddress ? [r.request.ipAddress] : [])))]
  const sharing = ips.length
    ? await db
        .select({
          id: accessRequest.id,
          ipAddress: accessRequest.ipAddress,
          fullName: accessRequest.fullName,
          email: user.email,
          status: accessRequest.status,
        })
        .from(accessRequest)
        .innerJoin(user, eq(user.id, accessRequest.userId))
        .where(inArray(accessRequest.ipAddress, ips))
        .orderBy(desc(accessRequest.createdAt))
    : []

  return rows.map(({ request, email }) => {
    const address = normalizeEmail(email)
    const year = request.graduationYear
    const inYear = (p: ProfileRef) => year !== null && p.years.includes(year)
    const candidates: SuggestedProfile[] = (candidatesOf.get(request.id) ?? []).map((c) => {
      const ref = refs.get(c.id)!
      return { ...ref, likely: c.sameName && cohortFits(year, ref.years) }
    })
    // Bare ett sannsynlig treff i kullet personen oppga: det er nesten sikkert dem.
    const sure = candidates.filter((c) => c.likely && inYear(c))
    return {
      id: request.id,
      status: request.status,
      createdAt: request.createdAt,
      decidedAt: request.decidedAt,
      fullName: request.fullName,
      graduationYear: year,
      linkedinUrl: request.linkedinUrl,
      note: request.note,
      email: address,
      profile: refs.get(request.profilePersonId ?? '') ?? null,
      emailOnProfile: onProfile.some(
        (e) => e.personId === request.profilePersonId && e.email === address,
      ),
      suggestions: candidates
        .sort(
          (a, b) => Number(b.likely) - Number(a.likely) || Number(inYear(b)) - Number(inYear(a)),
        )
        .slice(0, 4),
      recommendedPersonId:
        request.profilePersonId ?? (sure.length === 1 ? sure[0]!.personId : null),
      ownDomain: ownDomain(address),
      origin: {
        ipAddress: request.ipAddress,
        country: request.country,
        userAgent: request.userAgent,
        sameIp: sharing
          .filter((s) => s.ipAddress === request.ipAddress && s.id !== request.id)
          .slice(0, 5)
          .map((s) => ({ fullName: s.fullName, email: normalizeEmail(s.email), status: s.status })),
      },
      welcomeEmail: welcomeOf.get(request.userId) ?? null,
      welcomePending: welcomeQueued.has(request.userId),
    }
  })
}

/**
 * Sender velkomsten («Du er med i ESAF») for en godkjent forespørsel nå, også om
 * den er sendt før, eller ble godkjent før velkomsten fantes. Til adressen
 * personen logger inn med, og bare om de er aktive med bekreftet konto. Den
 * automatiske velkomsten regnes da som sendt, så den ikke kommer i tillegg.
 */
export async function sendWelcomeEmail(
  db: Db,
  viewer: Viewer,
  mailer: Mailer | null,
  input: { requestId: string; appUrl: string },
): Promise<{ to: string }> {
  assertCan(viewer, 'members.review')
  if (!mailer) throw new DomainError('E-post er ikke satt opp på serveren.')
  const [row] = await db
    .select({
      status: accessRequest.status,
      graduationYear: accessRequest.graduationYear,
      email: user.email,
      verified: user.emailVerified,
      personId: person.id,
      fullName: person.fullName,
      membership: membership.status,
    })
    .from(accessRequest)
    .innerJoin(user, eq(user.id, accessRequest.userId))
    .leftJoin(person, eq(person.userId, user.id))
    .leftJoin(membership, eq(membership.personId, person.id))
    .where(eq(accessRequest.id, input.requestId))
  if (!row) throw new DomainError('Fant ikke forespørselen.')
  if (row.status !== 'approved' || !row.personId || row.membership !== 'active') {
    throw new DomainError('Velkomsten sendes bare til godkjente, aktive medlemmer.')
  }
  if (!row.verified) throw new DomainError('Kontoen har ikke bekreftet e-postadressen sin.')
  const [cohortRow] = row.graduationYear
    ? [{ year: row.graduationYear }]
    : await db
        .select({ year: cohort.graduationYear })
        .from(personCohort)
        .innerJoin(cohort, eq(cohort.id, personCohort.cohortId))
        .where(and(eq(personCohort.personId, row.personId), eq(personCohort.relation, 'student')))
        .orderBy(desc(cohort.graduationYear))
        .limit(1)
  try {
    await mailer.send({
      to: row.email,
      ...welcomeEmail({
        name: row.fullName,
        url: new URL('/', input.appUrl).href,
        graduationYear: cohortRow?.year ?? null,
      }),
      log: { kind: 'welcome', personId: row.personId },
    })
  } catch (error) {
    // Meldingen sier hva som skjedde, uten adresser eller nøkler.
    if (error instanceof EmailError) throw new DomainError(error.message)
    throw error
  }
  await db
    .update(notification)
    .set({ emailedAt: new Date() })
    .where(
      and(
        eq(notification.recipientPersonId, row.personId),
        eq(notification.type, 'welcome'),
        isNull(notification.emailedAt),
      ),
    )
  await db.insert(auditEvent).values({
    actorPersonId: viewer!.personId,
    action: 'email.welcome',
    subjectPersonId: row.personId,
    details: { requestId: input.requestId },
  })
  return { to: row.email }
}

type RequestRow = typeof accessRequest.$inferSelect

/**
 * Godkjenner inne i en transaksjon. Med en profil kobles kontoen til den og får
 * profilens kull; ellers blir personen fra registreringen medlem i oppgitt kull.
 */
async function approveInTx(
  tx: Tx,
  request: RequestRow,
  applicantPersonId: string,
  profilePersonId: string | null,
  actorPersonId: string | null,
): Promise<string> {
  const decided = { decidedAt: new Date(), decidedByPersonId: actorPersonId }
  let personId = applicantPersonId
  if (profilePersonId) {
    await linkAccountInTx(tx, { pendingPersonId: applicantPersonId, profilePersonId })
    personId = profilePersonId
    if (request.linkedinUrl) {
      const [profile] = await tx
        .select({ linkedinUrl: person.linkedinUrl })
        .from(person)
        .where(eq(person.id, personId))
      if (!profile?.linkedinUrl) {
        await tx
          .update(person)
          .set({ linkedinUrl: request.linkedinUrl })
          .where(eq(person.id, personId))
      }
    }
  } else {
    await tx
      .update(person)
      .set({ fullName: request.fullName, linkedinUrl: request.linkedinUrl })
      .where(eq(person.id, personId))
    if (request.graduationYear) {
      await tx
        .insert(cohort)
        .values({ graduationYear: request.graduationYear })
        .onConflictDoNothing()
      const [c] = await tx
        .select({ id: cohort.id })
        .from(cohort)
        .where(eq(cohort.graduationYear, request.graduationYear))
      await tx.insert(personCohort).values({ personId, cohortId: c!.id }).onConflictDoNothing()
    }
  }
  // Også en profil kullisten importerte som ventende blir aktiv: admin har nå godkjent personen.
  await tx
    .update(membership)
    .set({ status: 'active', ...decided })
    .where(eq(membership.personId, personId))
  await tx
    .update(accessRequest)
    .set({ status: 'approved', profilePersonId, ...decided })
    .where(eq(accessRequest.id, request.id))
  // Først nå er personen aktiv, koblet til profilen og i riktig kull.
  await notifyMemberApproved(tx, personId, { emailWelcome: true })
  return personId
}

/**
 * Admin godkjenner eller avslår. Ved godkjenning kan admin velge en annen profil
 * enn den personen valgte (`profilePersonId`), eller ingen (`null`). Uten profil
 * blir personen en ny person. Står personen trolig i kullisten allerede (samme
 * navn i et kull som passer, eller profilen personen valgte selv), avvises det
 * med mindre admin har bekreftet at det er en annen person (`newPerson: true`).
 */
export async function decideAccessRequest(
  db: Db,
  viewer: Viewer,
  input: {
    requestId: string
    decision: 'approve' | 'reject'
    profilePersonId?: string | null
    newPerson?: boolean
  },
): Promise<void> {
  assertCan(viewer, 'members.review')
  await db.transaction(async (tx) => {
    const [request] = await tx
      .select()
      .from(accessRequest)
      .where(eq(accessRequest.id, input.requestId))
      .for('update')
    if (!request || request.status !== 'open')
      throw new DomainError('Fant ikke en åpen forespørsel.')
    const [applicant] = await tx
      .select({ id: person.id })
      .from(person)
      .where(eq(person.userId, request.userId))
    if (!applicant) throw new DomainError('Fant ikke kontoen bak forespørselen.')
    if (applicant.id === viewer.personId) {
      throw new DomainError('Du kan ikke behandle din egen forespørsel.')
    }

    if (input.decision === 'reject') {
      const decided = { decidedAt: new Date(), decidedByPersonId: viewer.personId }
      await tx
        .update(membership)
        .set({ status: 'inactive', ...decided })
        .where(eq(membership.personId, applicant.id))
      await tx
        .update(accessRequest)
        .set({ status: 'rejected', ...decided })
        .where(eq(accessRequest.id, request.id))
      await tx.insert(auditEvent).values({
        actorPersonId: viewer.personId,
        action: 'access.reject',
        subjectPersonId: applicant.id,
        details: { requestId: request.id },
      })
      return
    }

    const profilePersonId =
      input.profilePersonId === undefined ? request.profilePersonId : input.profilePersonId
    const likely = profilePersonId === null ? await likelyProfiles(tx, request) : []
    if (likely.length && input.newPerson !== true) {
      const names = likely
        .map((p) => (p.years.length ? `${p.fullName} (ES ${p.years.join(', ')})` : p.fullName))
        .join(' og ')
      throw new DomainError(
        `${names} står allerede i kullisten og er trolig samme person. Koble forespørselen til profilen, eller bekreft at det er en annen person.`,
      )
    }
    const personId = await approveInTx(tx, request, applicant.id, profilePersonId, viewer.personId)
    await tx.insert(auditEvent).values({
      actorPersonId: viewer.personId,
      action: 'access.approve',
      subjectPersonId: personId,
      details: {
        requestId: request.id,
        profilePersonId,
        // Admin bekreftet at det er en annen person enn disse profilene.
        ...(likely.length && { notProfiles: likely.map((p) => p.personId) }),
      },
    })
  })
}

/**
 * Rolle gitt av en lokal operatør med direkte databasetilgang, via
 * `pnpm admin:grant`. Brukes til første hovedadmin; senere roller gis i appen.
 * Krever at kontoen finnes og har bekreftet e-post. Har kontoen en åpen
 * forespørsel, godkjennes den samtidig, så kontoen kobles til profilen personen
 * valgte fra kullisten.
 */
export async function grantRoleAsOperator(
  db: Db,
  input: { email: string; reason: string; role?: MemberRole },
): Promise<{ personId: string; fullName: string; role: MemberRole }> {
  const role = input.role ?? 'owner'
  const email = normalizeEmail(input.email)
  const [account] = await db.select().from(user).where(eq(user.email, email))
  if (!account) throw new DomainError(`Fant ingen konto med e-post ${email}.`)
  if (!account.emailVerified) {
    throw new DomainError('Kontoen har ikke bekreftet e-postadressen sin ennå.')
  }

  return db.transaction(async (tx) => {
    let personId = await ensurePersonForVerifiedUser(tx, account)
    const [request] = await tx
      .select()
      .from(accessRequest)
      .where(and(eq(accessRequest.userId, account.id), eq(accessRequest.status, 'open')))
      .for('update')
    if (request) personId = await approveInTx(tx, request, personId, request.profilePersonId, null)
    await tx
      .update(membership)
      .set({ status: 'active', role, decidedAt: new Date(), decidedByPersonId: null })
      .where(eq(membership.personId, personId))
    await tx.insert(auditEvent).values({
      actorPersonId: null,
      action: 'operator.grant_role',
      subjectPersonId: personId,
      details: { role, reason: input.reason, approvedRequest: request?.id ?? null },
    })
    const [p] = await tx
      .select({ fullName: person.fullName })
      .from(person)
      .where(eq(person.id, personId))
    return { personId, fullName: p!.fullName, role }
  })
}

/** Markerer at et nytt medlem er ferdig med (eller hoppet over) velkomststegene. */
export async function finishOnboarding(db: Db, viewer: Viewer): Promise<void> {
  assertMember(viewer)
  await db.update(person).set({ onboardedAt: new Date() }).where(eq(person.id, viewer.personId))
}
