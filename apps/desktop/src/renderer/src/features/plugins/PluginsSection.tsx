import { FolderOpen, Package, Puzzle, RefreshCw, Trash2 } from 'lucide-react'
import type { PluginInfo, PluginTeamOffer } from '@shared/api'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Input'
import { api } from '@/lib/api'
import { useT } from '@/lib/i18n'
import { errorMessage } from '@/lib/utils'
import { toast } from '@/store/ui'
import { chooseAndInstall, installTeamOffer, permissionText, removePlugin, usePlugins } from './plugins'

/** Settings → Plugins: what is installed, from where, what it may do; install, switch off, remove. */
export function PluginsSection() {
  const t = useT()
  const listing = usePlugins((s) => s.listing)
  if (!listing) return null
  const off = listing.turnedOff

  return (
    <>
      <p className="text-[12.5px] text-fg-muted">
        {t('Plugins add their own screens and AI tools for the tables they know. They only read, and only the connection they are opened on.')}
      </p>
      {off && <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[12.5px]">{t('Plugins are turned off by your organization.')}</div>}
      {listing.managedProblems.map((problem) => (
        <div key={problem} className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-[12px]">
          {t('A plugin your organization installs could not be installed:')} <span className="font-mono">{problem}</span>
        </div>
      ))}
      <div className="flex gap-2">
        <Button size="sm" icon={<Puzzle size={13} />} disabled={off} onClick={() => void chooseAndInstall('file')}>
          {t('Install plugin…')}
        </Button>
        <Button size="sm" icon={<FolderOpen size={13} />} disabled={off} onClick={() => void chooseAndInstall('folder')}>
          {t('Load from folder…')}
        </Button>
      </div>
      {listing.plugins.length === 0 ? (
        <p className="text-[12.5px] text-fg-faint">{t('No plugins are installed.')}</p>
      ) : (
        <div className="flex flex-col gap-3">
          {listing.plugins.map((p) => (
            <PluginRow key={p.id} plugin={p} />
          ))}
        </div>
      )}
      {listing.team && (listing.team.offers.length > 0 || listing.team.problems.length > 0) && (
        <>
          <h3 className="mt-2 text-[12.5px] font-medium">{t('From your team')}</h3>
          <p className="text-[12px] text-fg-muted">{t('Plugins in the team folder. Nothing is installed until you choose to.')}</p>
          {listing.team.problems.map((problem) => (
            <div key={problem} className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-[12px]">
              {t('A plugin in the team folder can’t be used:')} <span className="font-mono">{problem}</span>
            </div>
          ))}
          <div className="flex flex-col gap-3">
            {listing.team.offers.map((o) => (
              <TeamOfferRow key={o.file} offer={o} />
            ))}
          </div>
        </>
      )}
    </>
  )
}

function TeamOfferRow({ offer: o }: { offer: PluginTeamOffer }) {
  const t = useT()
  const m = o.manifest
  const status =
    o.refusal !== undefined
      ? t(o.refusal)
      : o.change === 'same'
        ? t('Installed')
        : o.change === 'downgrade'
          ? t('Older than the installed version {version}', { version: o.installed?.version ?? '' })
          : o.change === 'update'
            ? t('Version {version} is installed', { version: o.installed?.version ?? '' })
            : undefined
  return (
    <div data-team-plugin={o.file} className="flex flex-col gap-1.5 rounded-md border border-line p-3">
      <div className="flex items-baseline gap-2">
        <Puzzle size={13} className="shrink-0 self-center text-fg-faint" />
        <span className="text-[13px] font-medium">{m.name}</span>
        <span className="text-[12px] text-fg-faint">{m.version}</span>
        {m.author && <span className="text-[12px] text-fg-muted">· {m.author}</span>}
      </div>
      {m.description && <p className="text-[12.5px] text-fg-muted">{m.description}</p>}
      <p className="truncate font-mono text-[11.5px] text-fg-faint" title={o.file}>
        {o.file}
      </p>
      <ul className="list-disc pl-5 text-[12px] text-fg-muted">
        {m.permissions.map((perm) => (
          <li key={perm}>{permissionText(perm)}</li>
        ))}
      </ul>
      <div className="mt-1 flex items-center gap-3">
        {status && <span className="text-[12px] text-fg-muted">{status}</span>}
        {!o.refusal && (o.change === 'new' || o.change === 'update') && (
          <Button size="xs" className="ml-auto" onClick={() => void installTeamOffer(o)}>
            {o.change === 'update' ? t('Update') : t('Install')}
          </Button>
        )}
      </div>
    </div>
  )
}

function PluginRow({ plugin: p }: { plugin: PluginInfo }) {
  const t = useT()
  const managed = p.source === 'managed'
  const act = async (run: () => Promise<void>) => {
    try {
      await run()
      await usePlugins.getState().load()
    } catch (err) {
      toast({ kind: 'error', message: t('The plugin could not be changed'), detail: errorMessage(err) })
    }
  }
  return (
    <div data-plugin={p.id} className="flex flex-col gap-1.5 rounded-md border border-line p-3">
      <div className="flex items-baseline gap-2">
        <Puzzle size={13} className="shrink-0 self-center text-fg-faint" />
        <span className="text-[13px] font-medium">{p.name}</span>
        <span className="text-[12px] text-fg-faint">{p.version}</span>
        {p.author && <span className="text-[12px] text-fg-muted">· {p.author}</span>}
        <span className="ml-auto text-[11.5px] text-fg-faint">
          {managed ? t('Installed by your organization') : p.source === 'folder' ? t('From a folder (development)') : t('Installed from a file')}
        </span>
      </div>
      {p.description && <p className="text-[12.5px] text-fg-muted">{p.description}</p>}
      {p.source === 'folder' && p.folder && <p className="truncate font-mono text-[11.5px] text-fg-faint" title={p.folder}>{p.folder}</p>}
      <ul className="list-disc pl-5 text-[12px] text-fg-muted">
        {p.permissions.map((perm) => (
          <li key={perm}>{permissionText(perm)}</li>
        ))}
        {p.views.length > 0 && <li>{t('Screens: {names}', { names: p.views.map((v) => v.title).join(', ') })}</li>}
        {p.tools && <li>{t('AI tools named {prefix}_…', { prefix: p.tools.prefix })}</li>}
      </ul>
      {p.status === 'policy' && <p className="text-[12px] text-warning">{t('Turned off by your organization.')}</p>}
      {p.status === 'broken' && <p className="text-[12px] text-danger">{t('Its files could not be read: {problem}', { problem: p.problem ?? '' })}</p>}
      <div className="mt-1 flex items-center gap-3">
        {!managed && <Checkbox checked={p.status !== 'disabled'} disabled={p.status === 'policy'} onChange={(on) => void act(() => api.setPluginEnabled(p.id, on))} label={t('Enabled')} />}
        <div className="ml-auto flex gap-2">
          {p.homepage && (
            <Button size="xs" onClick={() => void api.openExternal(p.homepage!)}>
              {t('Website')}
            </Button>
          )}
          {p.source === 'folder' && (
            <Button size="xs" icon={<RefreshCw size={12} />} onClick={() => void act(() => api.reloadPlugin(p.id))}>
              {t('Reload')}
            </Button>
          )}
          {p.source === 'folder' && (
            <Button
              size="xs"
              icon={<Package size={12} />}
              onClick={() =>
                void api.packPlugin(p.id).then(
                  (r) => r && toast({ kind: 'success', message: t('Packed {name}', { name: p.name }), detail: r.path }),
                  (err: unknown) => toast({ kind: 'error', message: t('The plugin could not be packed'), detail: errorMessage(err) }),
                )
              }
            >
              {t('Pack…')}
            </Button>
          )}
          {!managed && (
            <Button size="xs" icon={<Trash2 size={12} />} onClick={() => void removePlugin(p)}>
              {t('Remove')}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
