'use client'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Box, IconButton, Tooltip, Typography, useTheme } from '@mui/material'
import { useTranslations } from 'next-intl'
import { MATRIX_PAGE, bands, byProject, matrixPage, pageCount, type Band, type Cell, type MatrixNamespace } from '@/lib/k8s/network/matrix'
import type { IsolatingPolicy } from '@/lib/k8s/traffic/policies'
import { CELLS, CELL_ICON, CELL_ICON_FROM, cellColor, fitCellSize } from './networkUi'

/** Room kept under the matrix, above the bottom of the pane that scrolls it (the pane's own padding). */
const BOTTOM = 20

/** The pane the matrix scrolls in: its nearest ancestor that scrolls, else the window. */
function paneBottom(el: HTMLElement): number {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY
    if (y === 'auto' || y === 'scroll') return p.getBoundingClientRect().bottom
  }
  return window.innerHeight
}

/**
 * A cell's sign, beside its colour; none for a cell nothing filters. Centred in
 * a box of the cell's inner size: an icon left inline sits on the text
 * baseline, above the middle.
 */
function CellSign({ cell, width, height }: { cell: Cell; width: number; height: number }) {
  const icon = CELL_ICON[cell]
  if (!icon) return null
  return (
    <Box component='span' sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width, height, lineHeight: 0 }}>
      <i className={icon} aria-hidden style={{ lineHeight: 1, display: 'block' }} />
    </Box>
  )
}

/** A namespace's name in the matrix: a button opening it when the matrix can, plain text otherwise. */
function NameButton({ name, onOpen, col = false, sx }: { name: string; onOpen?: (namespace: string) => void; col?: boolean; sx: Record<string, unknown> }) {
  const mark = col ? { 'data-col-label': '' } : {}
  if (!onOpen) return <Box component='span' {...mark} sx={{ fontWeight: 500, ...sx }}>{name}</Box>
  return (
    <Box
      component='button' type='button' {...mark} onClick={() => onOpen(name)}
      sx={{
        all: 'unset', cursor: 'pointer', fontWeight: 500, font: 'inherit', ...sx,
        '&:hover, &:focus-visible': { color: 'primary.main', textDecoration: 'underline' },
      }}
    >{name}</Box>
  )
}

/** "1-30 of 45" with the arrows to move by a page. */
function Pager({ label, page, count, total, onPage }: { label: string; page: number; count: number; total: number; onPage: (p: number) => void }) {
  const t = useTranslations('kubernetes.policies.network.matrix')
  const from = page * MATRIX_PAGE + 1
  const to = Math.min(total, (page + 1) * MATRIX_PAGE)
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
      <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('range', { label, from, to, total })}</Typography>
      <IconButton size='small' aria-label={t('previous', { label })} disabled={page === 0} onClick={() => onPage(page - 1)}><i className='ri-arrow-left-s-line' /></IconButton>
      <IconButton size='small' aria-label={t('next', { label })} disabled={page >= count - 1} onClick={() => onPage(page + 1)}><i className='ri-arrow-right-s-line' /></IconButton>
    </Box>
  )
}

/** The table's outer border spacing, left out of the room the cells share. */
const EDGE = 4

/**
 * Column labels lean at 45 degrees from the foot of their column, at most
 * SLANT_LABEL wide, in one size whatever the cells' (their length sets the
 * room above the cells, which sets the cells). The longest of a page rises
 * slantRise(run) high and passes the last column by as much on the right,
 * room kept free beside the cells. Above the next columns' headers they lean
 * over, so that a click on them reaches them.
 */
const SLANT_LABEL = 160
const SLANT_FONT = '0.75rem'
const slantRise = (run: number) => Math.ceil(Math.min(run, SLANT_LABEL) * Math.SQRT1_2)

/**
 * The room the matrix may fill: its box's width, and the height left below
 * its top in the pane that scrolls it, less the labels. Measured again as the page resizes and when
 * the page of the matrix (`key`) changes; unchanged values cause no render.
 */
function useRoom(key: string) {
  const box = useRef<HTMLDivElement>(null)
  const corner = useRef<HTMLTableCellElement>(null)
  const head = useRef<HTMLTableSectionElement>(null)
  const [room, setRoom] = useState({ width: 0, height: 0, labelWidth: 0, headerHeight: 0, run: 0 })
  useEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => {
      const run = Math.max(0, ...[...el.querySelectorAll<HTMLElement>('[data-col-label]')].map(b => b.scrollWidth))
      const next = {
        run,
        width: Math.max(0, el.clientWidth - EDGE - slantRise(run)),
        height: Math.max(0, paneBottom(el) - el.getBoundingClientRect().top - BOTTOM - EDGE),
        labelWidth: corner.current?.offsetWidth ?? 0,
        headerHeight: head.current?.offsetHeight ?? 0,
      }
      setRoom(prev => (Object.keys(next) as (keyof typeof next)[]).every(k => prev[k] === next[k]) ? prev : next)
    }
    measure()
    // The labels' length is read once the page's fonts are in.
    void document.fonts?.ready.then(measure)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    ro?.observe(el)
    window.addEventListener('resize', measure)
    return () => { ro?.disconnect(); window.removeEventListener('resize', measure) }
  }, [key])
  return { box, corner, head, room }
}

/** The bracket of a project over its columns, or beside its rows. */
const BAND_LINE = 2

/** A project's name over or beside its namespaces; outside any project, said so in a lighter tone. */
function BandLabel({ band, outside }: { band: Band; outside: string }) {
  const name = band.project ?? outside
  return (
    <Tooltip title={name} disableInteractive>
      <Box component='span' sx={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: band.project ? 600 : 400, color: band.project ? 'text.primary' : 'text.secondary' }}>
        {name}
      </Box>
    </Tooltip>
  )
}

/**
 * Which namespace reaches which, read from the policies alone: one row per
 * source, one column per destination, at most 30 of each per page. The cells
 * grow to fill the room the view has, and show their sign once large enough.
 * A cell opens its destination with the reason of its state; a label, its namespace.
 * When some namespaces belong to a project, rows and columns go project by
 * project, each run of a project bracketed under its name: what a project
 * lets in from another reads as a block.
 */
export function NetworkMatrix({ namespaces, policies, onOpen }: {
  namespaces: MatrixNamespace[]
  policies: IsolatingPolicy[]
  /** A namespace picked (a label), or a cell: its destination, seen from its source (`from`). */
  onOpen?: (namespace: string, from?: string) => void
}) {
  const t = useTranslations('kubernetes.policies.network.matrix')
  const theme = useTheme()
  const [rowPage, setRowPage] = useState(0)
  const [colPage, setColPage] = useState(0)
  const [hover, setHover] = useState<{ r: number; c: number } | null>(null)
  const pages = pageCount(namespaces.length)
  const ordered = useMemo(() => byProject(namespaces), [namespaces])
  const projectOf = useMemo(() => {
    const of = new Map(namespaces.map(n => [n.name, n.project?.name ?? null]))
    return (name: string) => of.get(name) ?? null
  }, [namespaces])
  const grouped = namespaces.some(n => n.project)
  const page = useMemo(() => matrixPage(ordered, policies, Math.min(rowPage, pages - 1), Math.min(colPage, pages - 1)), [ordered, policies, rowPage, colPage, pages])
  const colBands = grouped ? bands(page.cols, projectOf) : []
  const rowBands = new Map((grouped ? bands(page.rows, projectOf) : []).map(b => [b.start, b]))
  const present = new Set<Cell>(page.cells.flat())
  const { box, corner, head, room } = useRoom(`${rowPage}:${colPage}:${namespaces.length}`)
  const size = fitCellSize(room, page.rows.length, page.cols.length)
  const signs = size.height >= CELL_ICON_FROM && size.width >= CELL_ICON_FROM
  const label = signs ? '0.8rem' : '0.75rem'
  const slantHead = slantRise(room.run) + 16

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }} data-testid='network-matrix'>
      <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('intro')}</Typography>
      <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap', alignItems: 'center' }}>
        {CELLS.filter(c => present.has(c)).map(c => (
          <Box key={c} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <Box sx={{ width: 12, height: 12, borderRadius: 0.5, bgcolor: cellColor(theme, c), border: 1, borderColor: 'divider' }} />
            <Typography variant='caption'>{t(`cell.${c}`)}</Typography>
          </Box>
        ))}
        <Box sx={{ flex: 1 }} />
        {pages > 1 && <Pager label={t('sources')} page={rowPage} count={pages} total={namespaces.length} onPage={setRowPage} />}
        {pages > 1 && <Pager label={t('destinations')} page={colPage} count={pages} total={namespaces.length} onPage={setColPage} />}
      </Box>
      <Box ref={box} sx={{ overflow: 'auto', maxWidth: '100%' }}>
        <Box component='table' sx={{ borderCollapse: 'separate', borderSpacing: 2, fontSize: label }}>
          <thead ref={head}>
            <tr>
              <Box
                component='th' ref={corner} colSpan={grouped ? 2 : 1} rowSpan={grouped ? 2 : 1}
                sx={{ textAlign: 'left', verticalAlign: 'bottom', pr: 1, fontWeight: 500, color: 'text.secondary', whiteSpace: 'nowrap' }}
              >{t('corner')}</Box>
              {page.cols.map((c, ci) => (
                <Box component='th' key={c} sx={{ verticalAlign: 'bottom', p: 0, width: size.width, minWidth: size.width, height: slantHead, position: 'relative' }}>
                  <NameButton name={c} onOpen={onOpen} col sx={{
                    fontSize: SLANT_FONT, position: 'absolute', zIndex: 1, left: '50%', bottom: 4, transform: 'rotate(-45deg)', transformOrigin: 'left bottom',
                    display: 'block', maxWidth: SLANT_LABEL, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'left',
                    color: hover?.c === ci ? 'primary.main' : 'text.secondary',
                  }} />
                </Box>
              ))}
            </tr>
            {grouped && (
              <tr>
                {colBands.map(b => (
                  <Box
                    component='th' key={`${b.start}:${b.project}`} colSpan={b.span} data-testid={`band-col-${b.project ?? ''}`}
                    sx={{ p: 0, pb: 0.25, fontWeight: 400, textAlign: 'center', borderBottom: BAND_LINE, borderColor: 'divider', maxWidth: b.span * (size.width + 2) }}
                  ><BandLabel band={b} outside={t('noProject')} /></Box>
                ))}
              </tr>
            )}
          </thead>
          <tbody>
            {page.rows.map((r, ri) => (
              <tr key={r}>
                {rowBands.has(ri) && (
                  <Box
                    component='th' rowSpan={rowBands.get(ri)!.span} data-testid={`band-row-${rowBands.get(ri)!.project ?? ''}`}
                    sx={{ verticalAlign: 'middle', textAlign: 'right', pr: 1, fontWeight: 400, maxWidth: 120, borderRight: BAND_LINE, borderColor: 'divider' }}
                  ><BandLabel band={rowBands.get(ri)!} outside={t('noProject')} /></Box>
                )}
                <Box component='th' sx={{ textAlign: 'right', pr: 1, fontWeight: 500, whiteSpace: 'nowrap', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', color: hover?.r === ri ? 'primary.main' : 'text.secondary' }}><NameButton name={r} onOpen={onOpen} sx={{ color: 'inherit' }} /></Box>
                {page.cells[ri].map((cell, ci) => (
                  <Tooltip key={page.cols[ci]} title={t('cellTitle', { from: r, to: page.cols[ci], state: t(`cell.${cell}`) })} disableInteractive>
                    <Box
                      component='td' data-cell={cell} aria-label={`${r} → ${page.cols[ci]} : ${t(`cell.${cell}`)}`}
                      {...(onOpen ? {
                        role: 'button', tabIndex: 0,
                        onClick: () => onOpen(page.cols[ci], r),
                        onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(page.cols[ci], r) } },
                      } : {})}
                      onMouseEnter={() => setHover({ r: ri, c: ci })} onMouseLeave={() => setHover(null)}
                      sx={{
                        width: size.width, height: size.height, p: 0, borderRadius: 0.5, bgcolor: cellColor(theme, cell), border: 1, borderColor: 'divider',
                        textAlign: 'center', verticalAlign: 'middle', color: 'text.secondary', fontSize: Math.round(Math.min(size.width, size.height) * 0.5),
                        cursor: onOpen ? 'pointer' : 'default',
                        '&:hover, &:focus-visible': { outline: 'none', borderColor: 'primary.main', boxShadow: `inset 0 0 0 1px ${theme.palette.primary.main}` },
                      }}
                    >
                      {signs && <CellSign cell={cell} width={size.width - 2} height={size.height - 2} />}
                    </Box>
                  </Tooltip>
                ))}
              </tr>
            ))}
          </tbody>
        </Box>
      </Box>
    </Box>
  )
}
