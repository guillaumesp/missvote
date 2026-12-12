import { AnimatePresence, motion } from 'framer-motion'
import { NOTES, NOTE_ORDER } from '../utils/notes'

/**
 * Drawer « qui a voté quoi » pour une candidate, dans l'onglet Groupe.
 * Liste tous les participants connus (connectés ou non) regroupés par note.
 */
export default function GroupVotesDrawer({ candidate, members, onClose, onSelectMember }) {
  return (
    <AnimatePresence>
      {candidate && (
        <motion.div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          onClick={onClose}
        >
          <motion.div
            role="dialog"
            aria-label={`Votes pour ${candidate.prenom} ${candidate.nom}`}
            className="relative w-full max-w-[430px] max-h-[80vh] flex flex-col bg-[var(--color-surface)] border border-[var(--color-border)] rounded-t-3xl sm:rounded-3xl overflow-hidden"
            initial={{ y: 50, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 50, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 300, damping: 30 }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={onClose}
              aria-label="Fermer"
              className="absolute top-3 right-3 z-10 w-9 h-9 rounded-full bg-black/50 backdrop-blur flex items-center justify-center text-[var(--color-text)] hover:bg-black/70"
            >
              ✕
            </button>

            <div className="flex gap-4 p-5 pb-3 shrink-0">
              <Mini candidate={candidate} />
              <div className="flex-1 min-w-0 pr-8">
                <div className="text-[10px] uppercase tracking-wider text-[var(--color-gold-light)] mb-0.5">
                  {candidate.region}
                </div>
                <h3 className="font-display text-xl leading-tight truncate">
                  {candidate.prenom} {candidate.nom}
                </h3>
                <div className="mt-0.5 text-xs text-[var(--color-text-muted)]">Votes du groupe</div>
              </div>
            </div>

            <VotesList candidate={candidate} members={members} onSelectMember={onSelectMember} />
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function VotesList({ candidate, members, onSelectMember }) {
  const byPseudo = (a, b) => Number(b.me) - Number(a.me) || a.pseudo.localeCompare(b.pseudo)
  const groups = NOTE_ORDER.map((key) => ({
    key,
    people: members.filter((m) => m.votes[candidate.id] === key).sort(byPseudo)
  })).filter((g) => g.people.length)
  const notRated = members.filter((m) => !m.votes[candidate.id]).sort(byPseudo)

  return (
    <div className="overflow-y-auto px-5 pb-6 flex flex-col gap-4">
      {groups.map(({ key, people }) => {
        const n = NOTES[key]
        return (
          <section key={key}>
            <h4 className="flex items-center gap-1.5 text-xs font-medium mb-2" style={{ color: n.hex }}>
              <span>{n.emoji}</span>
              {n.label}
              <span className="opacity-60 tabular-nums">· {people.length}</span>
            </h4>
            <PeopleList people={people} color={n.hex} onSelectMember={onSelectMember} />
          </section>
        )
      })}

      {notRated.length > 0 && (
        <section>
          <h4 className="text-xs font-medium mb-2 text-[var(--color-text-muted)]">
            Pas encore noté <span className="opacity-60 tabular-nums">· {notRated.length}</span>
          </h4>
          <PeopleList people={notRated} onSelectMember={onSelectMember} />
        </section>
      )}
    </div>
  )
}

function PeopleList({ people, color, onSelectMember }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {people.map((m) => (
        <button
          key={m.id}
          type="button"
          onClick={() => onSelectMember?.(m.id)}
          title={m.online ? 'Connecté · voir son classement' : 'Hors ligne · voir son classement'}
          className="inline-flex items-center px-2.5 py-1 rounded-full text-xs border transition-colors"
          style={{
            borderColor: color ? `${color}55` : 'var(--color-border)',
            background: color ? `${color}15` : 'transparent',
            color: color ? 'var(--color-text)' : 'var(--color-text-muted)'
          }}
        >
          <span
            className="inline-block w-1.5 h-1.5 rounded-full mr-1.5"
            style={{ background: m.online ? '#3DAF72' : 'var(--color-text-muted)', opacity: m.online ? 1 : 0.5 }}
          />
          {m.me ? `${m.pseudo} (moi)` : m.pseudo}
        </button>
      ))}
    </div>
  )
}

function Mini({ candidate }) {
  return (
    <div className="w-16 h-16 rounded-xl overflow-hidden border border-[var(--color-border)] shrink-0 bg-[var(--color-surface-2)]">
      {candidate.photo ? (
        <img
          src={candidate.photo}
          referrerPolicy="no-referrer"
          alt=""
          className="w-full h-full object-cover"
          onError={(e) => (e.currentTarget.style.display = 'none')}
        />
      ) : null}
    </div>
  )
}
