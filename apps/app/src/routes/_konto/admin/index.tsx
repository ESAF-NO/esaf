import type { AccessRequestView } from '@esaf/core'
import { createFileRoute, Link, notFound, useRouter } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import {
  AlertTriangle,
  Check,
  CircleCheck,
  Lock,
  Mail,
  Phone,
  Search,
  ShieldCheck,
  UserPlus,
  X,
} from 'lucide-react'
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react'
import { z } from 'zod'
import {
  Avatar,
  Button,
  Card,
  cx,
  EmptyState,
  ErrorText,
  Input,
  LinkedInIcon,
} from '#/components/ui.tsx'
import { decideRequest, fetchAccessRequests, resendWelcome } from '#/lib/access.functions.ts'
import { timeAgo } from '#/lib/format.ts'
import { countryLabel, describeUserAgent, looksAutomated, TOR } from '#/lib/request-origin.ts'
import { findUnclaimedProfiles } from '#/lib/members.functions.ts'

export const Route = createFileRoute('/_konto/admin/')({
  beforeLoad: ({ context: { viewer } }) => {
    if (!viewer.permissions.includes('members.review')) throw notFound()
  },
  validateSearch: z.object({ vis: z.enum(['behandlet']).optional().catch(undefined) }),
  loaderDeps: ({ search }) => ({ vis: search.vis }),
  loader: async ({ deps }) => {
    const open = await fetchAccessRequests({ data: { status: 'open' } })
    if (deps.vis !== 'behandlet') return { open, decided: [] }
    const [approved, rejected] = await Promise.all([
      fetchAccessRequests({ data: { status: 'approved' } }),
      fetchAccessRequests({ data: { status: 'rejected' } }),
    ])
    const decided = [...approved, ...rejected].sort(
      (a, b) => new Date(b.decidedAt ?? 0).getTime() - new Date(a.decidedAt ?? 0).getTime(),
    )
    return { open, decided }
  },
  head: () => ({ meta: [{ title: 'Forespørsler – Admin – ESAF' }] }),
  component: Requests,
  errorComponent: ({ error }) => (
    <ErrorText>{error instanceof Error ? error.message : 'Noe gikk galt.'}</ErrorText>
  ),
})

function Requests() {
  const { open, decided } = Route.useLoaderData()
  const { vis } = Route.useSearch()

  return (
    <div className="max-w-3xl">
      <p className="mb-5 text-sm text-stone-500">
        Ingen slipper inn uten at en admin har godkjent. Se hva som faktisk er bekreftet før du
        godkjenner.
      </p>
      <div className="mb-6 inline-flex rounded-xl bg-stone-200/60 p-1" role="tablist">
        {(
          [
            [undefined, `Åpne (${open.length})`],
            ['behandlet', 'Behandlet'],
          ] as const
        ).map(([value, label]) => (
          <Link
            key={label}
            to="/admin"
            search={{ vis: value }}
            role="tab"
            aria-selected={vis === value}
            className={cx(
              'inline-flex h-8 items-center rounded-lg px-3 text-sm font-medium transition',
              vis === value
                ? 'bg-white text-stone-950 shadow-card'
                : 'text-stone-600 hover:text-stone-900',
            )}
          >
            {label}
          </Link>
        ))}
      </div>

      {vis === 'behandlet' ? (
        decided.length === 0 ? (
          <EmptyState icon={ShieldCheck} title="Ingen forespørsler er behandlet ennå" />
        ) : (
          <Card className="divide-y divide-stone-100">
            {decided.map((r) => (
              <DecidedRow key={r.id} request={r} />
            ))}
          </Card>
        )
      ) : open.length === 0 ? (
        <EmptyState icon={ShieldCheck} title="Ingen venter på godkjenning">
          Nye forespørsler dukker opp her når noen har bekreftet e-posten og fortalt hvem de er.
          Uten e-post kommer folk inn med en{' '}
          <Link to="/admin/invitasjoner" className="font-medium text-brand-600 hover:underline">
            invitasjon
          </Link>
          .
        </EmptyState>
      ) : (
        <ul className="space-y-4">
          {open.map((r) => (
            <li key={r.id}>
              <RequestCard request={r} />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** En profil fra kullisten som forespørselen kan kobles til. */
type Option = {
  personId: string
  fullName: string
  years: number[]
  phone: string | null
  /** Skjult for medlemmer. Admin ser det likevel, for å ringe og sjekke. */
  phoneHidden: boolean
  /** Profilen personen valgte, eller samme navn i et kull som passer: nesten sikkert personen. */
  likely: boolean
}

function Signal({ tone, children }: { tone: 'ok' | 'strong' | 'warn'; children: ReactNode }) {
  const Icon = tone === 'warn' ? AlertTriangle : tone === 'strong' ? ShieldCheck : CircleCheck
  return (
    <li
      className={cx(
        'flex gap-2.5 text-sm',
        tone === 'strong' && 'font-medium text-emerald-800',
        tone === 'ok' && 'text-stone-700',
        tone === 'warn' && 'text-amber-800',
      )}
    >
      <Icon
        className={cx(
          'mt-0.5 size-4 shrink-0',
          tone === 'warn' ? 'text-amber-500' : 'text-emerald-600',
        )}
        aria-hidden
      />
      <span>{children}</span>
    </li>
  )
}

function RequestCard({ request: r }: { request: AccessRequestView }) {
  const router = useRouter()
  const toOption = (p: {
    personId: string
    fullName: string
    years: number[]
    phone: string | null
    phoneHidden: boolean
    likely?: boolean
  }): Option => ({
    personId: p.personId,
    fullName: p.fullName,
    years: p.years,
    phone: p.phone,
    phoneHidden: p.phoneHidden,
    likely: p.likely ?? false,
  })
  const [options, setOptions] = useState<Option[]>(() =>
    [...(r.profile ? [{ ...r.profile, likely: true }] : []), ...r.suggestions].map(toOption),
  )
  // Den klare profilen er valgt fra start. Finnes det forslag uten et klart valg,
  // må admin velge selv, også for å godkjenne som ny person. Ellers lages lett et
  // duplikat av en som allerede står i kullisten.
  const [selected, setSelected] = useState<string | null | undefined>(
    r.recommendedPersonId ?? (r.suggestions.length ? undefined : null),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const profilesLabel = useId()
  const chosen = options.find((o) => o.personId === selected) ?? null
  const strong = r.emailOnProfile && selected === r.profile?.personId
  const likely = options.filter((o) => o.likely)
  const duplicate = selected === null && likely.length > 0

  async function decide(decision: 'approve' | 'reject') {
    if (decision === 'approve' && selected === undefined) return
    setBusy(true)
    setError(null)
    try {
      await decideRequest({
        data: {
          requestId: r.id,
          decision,
          // «Ny person» er et bevisst valg: admin har sett advarselen om profilene over.
          ...(decision === 'approve' && {
            profilePersonId: selected,
            newPerson: selected === null,
          }),
        },
      })
      await router.invalidate()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Noe gikk galt.')
      setBusy(false)
    }
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const query = String(new FormData(event.currentTarget).get('query'))
    const found = await findUnclaimedProfiles({ data: { query } })
    setOptions((list) => [
      ...list,
      ...found
        .filter((f) => !list.some((o) => o.personId === f.personId))
        .map((f) => toOption({ ...f, years: f.cohortYears })),
    ])
  }

  return (
    <Card className="overflow-hidden">
      <div className="flex items-start gap-4 p-5">
        <Avatar name={r.fullName} size="md" muted />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <p className="font-semibold text-stone-950">{r.fullName}</p>
            <p className="text-xs text-stone-500">{timeAgo(r.createdAt)}</p>
          </div>
          <p className="truncate text-sm text-stone-500">{r.email}</p>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-stone-700">
            <span>{r.graduationYear ? `Sier ES ${r.graduationYear}` : 'Kull ikke oppgitt'}</span>
            {r.linkedinUrl && (
              <a
                href={r.linkedinUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-brand-600 hover:underline"
              >
                <LinkedInIcon className="size-3.5" /> LinkedIn
              </a>
            )}
          </p>
          {r.note && (
            <p className="mt-2.5 rounded-lg bg-stone-50 px-3 py-2 text-sm text-stone-600 ring-1 ring-stone-200/70 ring-inset">
              {r.note}
            </p>
          )}
        </div>
      </div>

      <div className="space-y-5 border-t border-stone-100 bg-stone-50/60 p-5">
        <div>
          <p className="text-sm font-medium text-stone-900">Hva er bekreftet</p>
          <ul className="mt-2 space-y-1.5">
            <Signal tone="ok">
              E-postadressen er bekreftet: personen har tilgang til innboksen.
            </Signal>
            {r.profile && r.emailOnProfile ? (
              <>
                <Signal tone="strong">
                  Adressen står i telefonlista på profilen personen valgte. Det er et sterkt tegn på
                  at det er riktig person.
                </Signal>
                {r.ownDomain && (
                  <Signal tone="warn">
                    Adressen er på et eget domene ({r.ownDomain}), ikke Gmail, Outlook eller
                    lignende. Et domene kan gå ut og bli kjøpt av noen andre, som da kan lage
                    adressen fra kullisten selv. Er du usikker på om personen fortsatt har det, så
                    ring nummeret fra lista.
                  </Signal>
                )}
              </>
            ) : (
              <Signal tone="warn">
                Adressen står ikke i telefonlista. Navn, kull og LinkedIn kan hvem som helst skrive
                inn, så sjekk selv før du godkjenner, for eksempel ved å ringe nummeret fra lista.
              </Signal>
            )}
          </ul>
        </div>

        <Origin request={r} />

        <div>
          <p id={profilesLabel} className="text-sm font-medium text-stone-900">
            Koble til profil fra kullisten
          </p>
          <ul className="mt-2 space-y-1.5" role="radiogroup" aria-labelledby={profilesLabel}>
            {options.map((o) => (
              <ProfileOption
                key={o.personId}
                option={o}
                selected={selected === o.personId}
                verified={r.emailOnProfile && o.personId === r.profile?.personId}
                hint={
                  o.personId === r.profile?.personId
                    ? 'Valgt av personen'
                    : o.likely
                      ? r.graduationYear !== null && o.years.includes(r.graduationYear)
                        ? 'Samme navn og kull'
                        : 'Samme navn'
                      : null
                }
                onSelect={() => setSelected(o.personId)}
              />
            ))}
            <li>
              <button
                type="button"
                role="radio"
                aria-checked={selected === null}
                onClick={() => setSelected(null)}
                className={cx(
                  'flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm ring-1 transition ring-inset',
                  selected === null
                    ? 'bg-white text-stone-950 ring-brand-500'
                    : 'text-stone-600 ring-stone-200 hover:bg-white',
                )}
              >
                <span className="grid size-8 place-items-center rounded-full bg-stone-100 text-stone-500">
                  <UserPlus className="size-4" aria-hidden />
                </span>
                {options.length ? 'Ingen av disse.' : 'Ingen profil.'} Godkjenn som ny person
                {r.graduationYear ? ` i ES ${r.graduationYear}` : ''}.
              </button>
            </li>
          </ul>
          {duplicate && (
            <p className="mt-2.5 flex gap-2.5 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-600/20 ring-inset">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-500" aria-hidden />
              <span>
                {likely.map((o) => o.fullName).join(' og ')} står allerede i kullisten og er trolig
                samme person. Godkjenner du som ny person, blir det to profiler for samme person.
                Velg profilen over, med mindre du vet at det er en annen.
              </span>
            </p>
          )}
          <form onSubmit={search} className="mt-2.5 flex gap-2">
            <Input
              name="query"
              placeholder="Søk etter en annen profil"
              minLength={2}
              required
              aria-label="Søk etter profil"
              className="h-9"
            />
            <Button type="submit" variant="secondary" size="sm" className="h-9">
              <Search className="size-4" aria-hidden /> Søk
            </Button>
          </form>
        </div>

        {error && <ErrorText>{error}</ErrorText>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {selected === undefined && (
            <p className="mr-auto text-sm text-stone-500">
              Velg hvem det er i kullisten, eller ny person.
            </p>
          )}
          <Button variant="secondary" disabled={busy} onClick={() => decide('reject')}>
            <X className="size-4" aria-hidden /> Avslå
          </Button>
          <Button
            variant={strong ? 'brand' : 'primary'}
            disabled={busy || selected === undefined}
            onClick={() => decide('approve')}
          >
            <Check className="size-4" aria-hidden />
            {chosen
              ? `Godkjenn som ${chosen.fullName}`
              : selected === null
                ? duplicate
                  ? 'Godkjenn som ny person likevel'
                  : 'Godkjenn som ny person'
                : 'Godkjenn'}
          </Button>
        </div>
      </div>
    </Card>
  )
}

/** Hvor forespørselen ble sendt fra: land, nettleser, IP og andre forespørsler fra samme IP. */
function Origin({ request: r }: { request: AccessRequestView }) {
  const { ipAddress, country, userAgent, sameIp } = r.origin
  // Sendt før dette ble lagret, eller ryddet bort etter at den ble behandlet.
  if (!ipAddress && !userAgent) return null
  const abroad = country !== null && country !== 'NO'
  return (
    <div>
      <p className="text-sm font-medium text-stone-900">Hvor forespørselen kom fra</p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-stone-500">Land</dt>
        <dd className="text-stone-800">{country ? countryLabel(country) : 'Ukjent'}</dd>
        <dt className="text-stone-500">Enhet</dt>
        <dd className="text-stone-800" title={userAgent ?? undefined}>
          {userAgent ? describeUserAgent(userAgent) : 'Ukjent'}
        </dd>
        {ipAddress && (
          <>
            <dt className="text-stone-500">IP</dt>
            <dd className="font-mono text-xs leading-5 break-all text-stone-800">{ipAddress}</dd>
          </>
        )}
      </dl>
      <ul className="mt-2 space-y-1.5">
        {country === TOR && (
          <Signal tone="warn">
            Sendt gjennom Tor, som skjuler hvor personen er. Sjekk ekstra nøye.
          </Signal>
        )}
        {abroad && country !== TOR && (
          <Signal tone="ok">
            Sendt fra utlandet. Mange ES-ere bor ute, men passer det med det du vet om personen?
          </Signal>
        )}
        {looksAutomated(userAgent) && (
          <Signal tone="warn">Sendt fra et verktøy eller skript, ikke en vanlig nettleser.</Signal>
        )}
        {sameIp.length > 0 && (
          <Signal tone="warn">
            Samme IP-adresse som{' '}
            {sameIp
              .map(
                (o) =>
                  `${o.fullName} (${o.email}, ${
                    o.status === 'open'
                      ? 'venter'
                      : o.status === 'approved'
                        ? 'godkjent'
                        : 'avslått'
                  })`,
              )
              .join(', ')}
            . Det kan være samme hjem, kontor eller mobilnett, men også én person med flere kontoer.
          </Signal>
        )}
      </ul>
    </div>
  )
}

function ProfileOption({
  option: o,
  selected,
  verified,
  hint,
  onSelect,
}: {
  option: Option
  selected: boolean
  verified: boolean
  /** Hvorfor profilen trolig er personen, når e-posten ikke viser det. */
  hint: string | null
  onSelect: () => void
}) {
  return (
    <li
      className={cx(
        'flex items-center gap-3 rounded-xl pr-3 ring-1 transition ring-inset',
        selected ? 'bg-white ring-brand-500' : 'ring-stone-200 hover:bg-white',
      )}
    >
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-3 py-2.5 pl-3 text-left"
      >
        <Avatar name={o.fullName} size="sm" muted />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 text-sm font-medium text-stone-950">
            <span className="truncate">{o.fullName}</span>
            {verified ? (
              <span className="rounded-full bg-emerald-50 px-1.5 py-px text-[11px] font-medium text-emerald-700 ring-1 ring-emerald-600/15 ring-inset">
                Samme e-post
              </span>
            ) : (
              hint && (
                <span className="shrink-0 rounded-full bg-stone-100 px-1.5 py-px text-[11px] font-medium text-stone-600 ring-1 ring-stone-300 ring-inset">
                  {hint}
                </span>
              )
            )}
          </span>
          <span className="block text-xs text-stone-500">
            {o.years.length ? `ES ${o.years.join(', ')}` : 'Uten kull'}
          </span>
        </span>
      </button>
      {o.phone && !verified && (
        <a
          href={`tel:${o.phone.replace(/[^+0-9]/g, '')}`}
          className="inline-flex shrink-0 items-center gap-1 text-xs text-stone-500 hover:text-brand-600"
          title={
            o.phoneHidden
              ? 'Nummeret fra telefonlista, skjult for medlemmer. Ring for å sjekke at det er personen selv.'
              : 'Nummeret fra telefonlista. Ring for å sjekke at det er personen selv.'
          }
        >
          {o.phoneHidden ? (
            <Lock className="size-3.5" aria-label="Skjult for medlemmer" />
          ) : (
            <Phone className="size-3.5" aria-hidden />
          )}{' '}
          {o.phone}
        </a>
      )}
    </li>
  )
}

function DecidedRow({ request: r }: { request: AccessRequestView }) {
  const approved = r.status === 'approved'
  // Godkjent som ny person, men en profil uten konto i kullisten har samme navn og kull.
  const twin = r.profile ? null : r.suggestions.find((s) => s.likely)
  return (
    <div className="flex items-center gap-3.5 px-4 py-3">
      <Avatar name={r.fullName} size="sm" muted={!approved} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-stone-950">
          {r.profile?.fullName ?? r.fullName}
        </p>
        <p className="truncate text-xs text-stone-500">{r.email}</p>
        {approved && <WelcomeStatus request={r} />}
        {approved && twin && (
          <p className="mt-1 flex items-center gap-1 text-xs text-amber-800">
            <AlertTriangle className="size-3.5 shrink-0 text-amber-500" aria-hidden />
            <span>
              Står trolig også i kullisten som {twin.fullName}.{' '}
              <Link
                to="/admin/gjennomgang"
                search={{ del: 'personer' }}
                className="font-medium text-brand-700 hover:underline"
              >
                Slå sammen
              </Link>
            </span>
          </p>
        )}
      </div>
      <span
        className={cx(
          'rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset',
          approved
            ? 'bg-emerald-50 text-emerald-700 ring-emerald-600/15'
            : 'bg-stone-100 text-stone-600 ring-stone-300',
        )}
      >
        {approved ? 'Godkjent' : 'Avslått'}
      </span>
      {r.decidedAt && (
        <span className="w-24 text-right text-xs text-stone-500">{timeAgo(r.decidedAt)}</span>
      )}
    </div>
  )
}

/** Om velkomsten («Du er med i ESAF») er sendt på e-post, og en knapp for å sende den nå. */
function WelcomeStatus({ request: r }: { request: AccessRequestView }) {
  const router = useRouter()
  const send = useServerFn(resendWelcome)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const w = r.welcomeEmail
  const pending = r.welcomePending

  // E-postjobben går hvert minutt: hent på nytt, så admin ser når velkomsten er sendt.
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => void router.invalidate(), 30_000)
    return () => clearTimeout(timer)
  }, [pending, router, r])

  async function run() {
    if (
      w?.status === 'sent' &&
      !confirm(
        `Velkomsten ble sendt ${timeAgo(w.at)}${w.by ? ` av ${w.by}` : ' automatisk'}. Sende den på nytt?`,
      )
    ) {
      return
    }
    setBusy(true)
    setResult(null)
    try {
      const { to } = await send({ data: { requestId: r.id } })
      setResult({ ok: true, text: `Sendt til ${to}.` })
      await router.invalidate()
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : 'Kunne ikke sende.' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span
        className={cx(
          'inline-flex items-center gap-1',
          !w ? 'text-stone-500' : w.status === 'sent' ? 'text-emerald-700' : 'text-red-700',
        )}
      >
        <Mail className="size-3.5" aria-hidden />
        {pending
          ? 'Velkomst sendes straks'
          : !w
            ? 'Ingen velkomst på e-post'
            : w.status === 'sent'
              ? `Velkomst sendt ${timeAgo(w.at)}${w.by ? ` av ${w.by}` : ''}`
              : `Velkomsten feilet ${timeAgo(w.at)}`}
      </span>
      {!pending && (
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="font-medium text-brand-700 hover:underline disabled:opacity-50"
        >
          {busy ? 'Sender …' : w?.status === 'sent' ? 'Send på nytt' : 'Send velkomst'}
        </button>
      )}
      <span role="status" className={result?.ok ? 'text-emerald-700' : 'text-red-700'}>
        {result?.text}
      </span>
    </div>
  )
}
