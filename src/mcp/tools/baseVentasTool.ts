import { ToolResult } from '../types';
import { resolveDateRange, todayInTimezone, REPORT_TIMEZONE } from './dates';
import {
  BANCO_POR_DEFECTO, BaseDeps, MAX_FILAS, SQL_CONTAR_CUPOS_USUARIOS, SQL_CUPOS_INSERT, SQL_LOTE_INSERT, defaultDeps, falla, fechaHoraEcuador,
  generarCodigo, hashIds, lotes, numero, resolverEstados, sqlHistorial, sqlLiberar, texto, validarCodigo, construirIdentificador
} from './baseTool';

/**
 * Herramientas buscar_base_por_ventas / aplicar_base_por_ventas (16-dic-2026).
 *
 * Otra forma de "sacar base", acordada con el usuario: en vez de cruzar con Asterisk, se parte de las bases (identificadorOriginal)
 * que MÁS VENDEN (estado 7, fijo) en un rango de fecha_alta, se eligen algunas, se piden los contactos de esas bases en ciertos
 * estados (por defecto 2 y 3), se eligen los asesores que hoy los tienen y se liberan (misma escritura que aplicar_base, modo normal).
 *  - Vista "bases": ranking de bases con ventas y métricas.
 *  - Vista "asesores": ranking de asesores actuales de los contactos de las bases elegidas.
 *  - Vista "resumen": total exacto a reasignar + código de confirmación (si ya se dio el destino del identificador).
 * Estados que NUNCA se liberan: 7 Venta Realizada, 10 Bloqueado, 26 Venta Anterior, 27 Detener Contacto, 30 Ventas Sin Cupo, 35 Pendiente Habilitación.
 */

export const ESTADO_VENTA = 7;
export const ESTADOS_PROHIBIDOS_VENTAS = [7, 10, 26, 27, 30, 35];
export const ESTADOS_POR_DEFECTO_VENTAS = [2, 3];
const MAX_IDENTIFICADOR = 100;
const LIMITE_BASES_POR_DEFECTO = 40;

export type VistaVentas = 'bases' | 'asesores' | 'resumen';
export interface VentasParams {
  vista: VistaVentas;
  mes?: number;
  anio?: number;
  fecha_desde?: string;
  fecha_hasta?: string;
  banco?: number;
  estados?: Array<string | number>;
  orden?: 'ventas' | 'tasa' | 'disponibles';
  minimo_ventas?: number;
  limite?: number;
  bases?: string[];
  asesores?: Array<string | number>;
  destino?: 'nuevo' | 'existente';
  nombre_identificador?: string;
  identificador_existente?: string;
}
export interface AplicarVentasParams extends Omit<VentasParams, 'vista'> {
  vista?: VistaVentas;
  codigo_confirmacion: string;
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------
const marcas = (n: number) => Array(n).fill('?').join(',');

/** Ranking de bases con ventas (estado 7) y métricas; "disponibles" y "asesores" se calculan con los estados pedidos. */
export const buildBasesQuery = (o: { banco: number; desde: string; hastaExclusivo: string; estados: number[] }) => {
  const m = marcas(o.estados.length);
  const sql =
    'SELECT R.identificadorOriginal AS base, CAST(SUM(R.estado = 7) AS SIGNED) AS ventas, COUNT(*) AS contactos, ' +
    `CAST(SUM(R.estado IN (${m})) AS SIGNED) AS disponibles, ` +
    `COUNT(DISTINCT CASE WHEN R.estado IN (${m}) THEN R.asignado END) AS asesores ` +
    'FROM notas_registros R WHERE R.banco = ? AND R.fecha_alta >= ? AND R.fecha_alta < ? AND LENGTH(R.telefono) = 10 ' +
    'AND R.identificadorOriginal IS NOT NULL GROUP BY R.identificadorOriginal HAVING SUM(R.estado = 7) > 0 ' +
    'ORDER BY ventas DESC, R.identificadorOriginal';
  return { sql, values: [...o.estados, ...o.estados, o.banco, `${o.desde} 00:00:00`, `${o.hastaExclusivo} 00:00:00`] as Array<string | number> };
};

/** Contactos de las bases elegidas en los estados pedidos (el estado 7 y los prohibidos ya se validaron antes). */
export const buildContactosQuery = (o: { banco: number; desde: string; hastaExclusivo: string; estados: number[]; bases: string[] }) => {
  const sql =
    'SELECT R.id_lista, R.telefono, R.asignado, R.estado, R.identificadorOriginal, R.fecha_alta, E.descripcion AS estado_descripcion ' +
    'FROM notas_registros R LEFT JOIN notas_registros_estados E ON R.estado = E.id_estados ' +
    `WHERE R.banco = ? AND R.fecha_alta >= ? AND R.fecha_alta < ? AND LENGTH(R.telefono) = 10 AND R.estado IN (${marcas(o.estados.length)}) ` +
    `AND R.identificadorOriginal IN (${marcas(o.bases.length)}) ORDER BY R.id_lista`;
  return { sql, values: [o.banco, `${o.desde} 00:00:00`, `${o.hastaExclusivo} 00:00:00`, ...o.estados, ...o.bases] as Array<string | number> };
};

export const sqlUsuarios = (n: number) => `SELECT id_usuario, nombres, tipo, estado FROM usuarios WHERE id_usuario IN (${marcas(n)})`;
export const SQL_CUPOS_FALTANTES_CONTAR =
  'SELECT COUNT(*) AS n FROM usuarios U WHERE U.tipo = 6 AND U.estado = 0 AND NOT EXISTS ' +
  '(SELECT 1 FROM notas_registros_cupos C WHERE C.id_usuario = U.id_usuario AND C.id_banco = ? AND C.id_identificador = ?)';
export const SQL_CUPOS_INSERT_FALTANTES =
  'INSERT INTO notas_registros_cupos (id_usuario, id_banco, id_identificador, cupo) SELECT U.id_usuario, ?, ?, 0 FROM usuarios U ' +
  'WHERE U.tipo = 6 AND U.estado = 0 AND NOT EXISTS ' +
  '(SELECT 1 FROM notas_registros_cupos C WHERE C.id_usuario = U.id_usuario AND C.id_banco = ? AND C.id_identificador = ?)';
/** Guarda dentro de la transacción: todo lo que se va a liberar sigue en las bases, estados y asesores elegidos (nunca una venta). */
export const sqlGuardia = (nIds: number, nBases: number, nEstados: number, nAsesores: number) =>
  `SELECT COUNT(*) AS n FROM notas_registros WHERE banco = ? AND id_lista IN (${marcas(nIds)}) AND estado IN (${marcas(nEstados)}) ` +
  `AND identificadorOriginal IN (${marcas(nBases)}) AND COALESCE(asignado, 0) IN (${marcas(nAsesores)})`;

// ---------------------------------------------------------------------------
// Funciones puras
// ---------------------------------------------------------------------------
const sinAcentos = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

export const resolverEstadosVentas = (
  lista: Array<string | number> | undefined,
  catalogo: Array<{ id_estados: number; descripcion: string | null }>
): number[] => {
  const ids = lista?.length ? resolverEstados(lista, catalogo) : [...ESTADOS_POR_DEFECTO_VENTAS];
  const nombre = (id: number) => `${id} ${catalogo.find((e) => Number(e.id_estados) === id)?.descripcion ?? ''}`.trim();
  const prohibidos = ids.filter((id) => ESTADOS_PROHIBIDOS_VENTAS.includes(id));
  if (prohibidos.length) {
    throw new Error(
      `Estado(s) prohibido(s) en esta búsqueda: ${prohibidos.map(nombre).join(', ')}. Nunca se liberan: ${ESTADOS_PROHIBIDOS_VENTAS.map(nombre).join('; ')}.`
    );
  }
  return [...ids].sort((a, b) => a - b);
};

export interface FilaContacto {
  id_lista: number;
  telefono: string | null;
  asignado: number | null;
  estado: number | null;
  identificadorOriginal: string | null;
  fecha_alta: unknown;
  estado_descripcion: string | null;
}

const marcaTiempo = (v: unknown): number => {
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(String(v ?? '').replace(' ', 'T'));
  return Number.isFinite(t) ? t : 0;
};

/** Un teléfono repetido se libera una sola vez: se conserva la fila con fecha_alta más reciente (a igualdad, el id_lista mayor). */
export const quitarTelefonosRepetidos = (filas: FilaContacto[]): { filas: FilaContacto[]; repetidas: number } => {
  const mejor = new Map<string, FilaContacto>();
  for (const f of filas) {
    const k = String(f.telefono);
    const a = mejor.get(k);
    if (!a || marcaTiempo(f.fecha_alta) > marcaTiempo(a.fecha_alta) || (marcaTiempo(f.fecha_alta) === marcaTiempo(a.fecha_alta) && f.id_lista > a.id_lista)) {
      mejor.set(k, f);
    }
  }
  const filasUnicas = [...mejor.values()].sort((x, y) => x.id_lista - y.id_lista);
  return { filas: filasUnicas, repetidas: filas.length - filasUnicas.length };
};

export interface Asesor {
  id: number;
  nombre: string;
  cantidad: number;
}

export const etiquetaAsesor = (id: number, u: { nombres: string | null; tipo: number | null; estado: number | null } | undefined): string => {
  if (!id) return 'SIN ASESOR (asignado = 0)';
  if (!u) return `USUARIO INEXISTENTE (id ${id})`;
  const nombre = String(u.nombres ?? '').trim() || `id ${id}`;
  if (numero(u.tipo) !== 6) return `${nombre} (no es asesor, tipo ${numero(u.tipo)})`;
  if (numero(u.estado) !== 0) return `${nombre} (asesor INACTIVO)`;
  return nombre;
};

export const rankingAsesores = (
  filas: FilaContacto[],
  usuarios: Map<number, { nombres: string | null; tipo: number | null; estado: number | null }>
): Asesor[] => {
  const m = new Map<number, number>();
  for (const f of filas) {
    const id = numero(f.asignado);
    m.set(id, (m.get(id) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([id, cantidad]) => ({ id, cantidad, nombre: etiquetaAsesor(id, usuarios.get(id)) }))
    .sort((a, b) => b.cantidad - a.cantidad || a.nombre.localeCompare(b.nombre));
};

/** Resuelve la selección del usuario (ids o nombres, parcial y sin acentos) contra el ranking. Ambiguo o desconocido = error. */
export const resolverAsesores = (pedidos: Array<string | number>, ranking: Asesor[]): Asesor[] => {
  const out: Asesor[] = [];
  const problemas: string[] = [];
  for (const p of pedidos) {
    const t = String(p).trim();
    let hallados: Asesor[];
    if (/^\d+$/.test(t)) hallados = ranking.filter((a) => a.id === Number(t));
    else {
      const palabras = sinAcentos(t).split(' ').filter(Boolean);
      hallados = palabras.length ? ranking.filter((a) => palabras.every((w) => sinAcentos(a.nombre).includes(w))) : [];
    }
    if (hallados.length === 1) {
      if (!out.some((a) => a.id === hallados[0].id)) out.push(hallados[0]);
    } else if (!hallados.length) problemas.push(`"${t}" no está en el ranking de asesores`);
    else problemas.push(`"${t}" es ambiguo: ${hallados.map((a) => `${a.nombre} (id ${a.id})`).join('; ')}`);
  }
  if (problemas.length) throw new Error(`${problemas.join('. ')}. Indique el id o el nombre completo.`);
  return out;
};

const contarPor = (filas: FilaContacto[], clave: (f: FilaContacto) => string) => {
  const m = new Map<string, number>();
  for (const f of filas) m.set(clave(f), (m.get(clave(f)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([valor, cantidad]) => ({ valor, cantidad }));
};

const redondear = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Lecturas compartidas
// ---------------------------------------------------------------------------
interface Contexto {
  hoy: string;
  banco: { id: number; nombre: string; prefijo: string | null };
  desde: string;
  hastaExclusivo: string;
  estados: number[];
  catalogo: Array<{ id_estados: number; descripcion: string | null }>;
}

const contexto = async (p: Omit<VentasParams, 'vista'>, deps: BaseDeps): Promise<Contexto> => {
  if (p.mes === undefined && !p.fecha_desde && !p.fecha_hasta) {
    throw new Error('Indique el rango de fechas de alta: fecha_desde y fecha_hasta (o mes y año).');
  }
  const ahora = deps.ahora();
  const bancoId = p.banco ?? BANCO_POR_DEFECTO;
  const [cat, bancoRows] = await Promise.all([
    deps.consultar('SELECT id_estados, descripcion FROM notas_registros_estados ORDER BY id_estados', []),
    deps.consultar('SELECT id_banco, banco, prefijo FROM notas_registros_bancos WHERE id_banco = ?', [bancoId])
  ]);
  if (!bancoRows.rows.length) throw new Error(`El banco ${bancoId} no existe en notas_registros_bancos.`);
  const b = bancoRows.rows[0];
  const { desde, hastaExclusivo } = resolveDateRange(p, ahora);
  return {
    hoy: todayInTimezone(ahora),
    banco: { id: Number(b.id_banco), nombre: String(b.banco ?? ''), prefijo: b.prefijo ? String(b.prefijo).trim() || null : null },
    desde,
    hastaExclusivo,
    estados: resolverEstadosVentas(p.estados, cat.rows),
    catalogo: cat.rows
  };
};

interface BaseRanking {
  base: string;
  ventas: number;
  contactos: number;
  disponibles: number;
  asesores: number;
}

const leerBases = async (c: Contexto, deps: BaseDeps): Promise<BaseRanking[]> => {
  const q = buildBasesQuery({ banco: c.banco.id, desde: c.desde, hastaExclusivo: c.hastaExclusivo, estados: c.estados });
  const r = await deps.consultar(q.sql, q.values, 5000);
  return r.rows.map((x: any) => ({
    base: String(x.base),
    ventas: numero(x.ventas),
    contactos: numero(x.contactos),
    disponibles: numero(x.disponibles),
    asesores: numero(x.asesores)
  }));
};

const nombresEstados = (c: Contexto) => c.estados.map((id) => `${id} ${c.catalogo.find((e) => Number(e.id_estados) === id)?.descripcion ?? ''}`.trim());

const validarBases = (pedidas: string[] | undefined, conVentas: BaseRanking[]): string[] => {
  const lista = [...new Set((pedidas ?? []).map((b) => String(b).trim()).filter(Boolean))];
  if (!lista.length) throw new Error('Indique las bases elegidas (bases): los identificadorOriginal exactos del ranking de la vista "bases".');
  const conocidas = new Set(conVentas.map((b) => b.base));
  const desconocidas = lista.filter((b) => !conocidas.has(b));
  if (desconocidas.length) {
    throw new Error(`No están entre las bases con ventas de ese rango y banco: ${desconocidas.join(', ')}. Use los nombres exactos de la vista "bases".`);
  }
  return [...lista].sort();
};

const leerContactos = async (c: Contexto, bases: string[], deps: BaseDeps) => {
  const q = buildContactosQuery({ banco: c.banco.id, desde: c.desde, hastaExclusivo: c.hastaExclusivo, estados: c.estados, bases });
  const r = await deps.consultar(q.sql, q.values, MAX_FILAS);
  if (r.truncated || r.rows.length > MAX_FILAS) throw new Error(`Hay más de ${MAX_FILAS} registros con esos filtros. Acorte el rango de fechas o elija menos bases.`);
  const unicos = quitarTelefonosRepetidos(r.rows as FilaContacto[]);
  const ids = [...new Set(unicos.filas.map((f) => numero(f.asignado)).filter((id) => id > 0))];
  const usuarios = new Map<number, { nombres: string | null; tipo: number | null; estado: number | null }>();
  for (const parte of lotes(ids, 500)) {
    const u = await deps.consultar(sqlUsuarios(parte.length), parte, 500);
    for (const x of u.rows) usuarios.set(Number(x.id_usuario), { nombres: x.nombres, tipo: x.tipo, estado: x.estado });
  }
  return { filas: unicos.filas, repetidas: unicos.repetidas, ranking: rankingAsesores(unicos.filas, usuarios) };
};

// ---------------------------------------------------------------------------
// Plan (resumen y aplicar)
// ---------------------------------------------------------------------------
interface PlanVentas {
  ctx: Contexto;
  bases: string[];
  asesores: Asesor[];
  filas: FilaContacto[];
  ids: number[];
  repetidas: number;
  destino: 'nuevo' | 'existente' | null;
  identificador: string | null;
  cuposPorCrear: number;
  bloqueos: string[];
  advertencias: string[];
  firma: unknown;
}

const calcularPlan = async (p: Omit<VentasParams, 'vista'>, userId: string, deps: BaseDeps): Promise<PlanVentas> => {
  const ctx = await contexto(p, deps);
  const bases = validarBases(p.bases, await leerBases(ctx, deps));
  const contactos = await leerContactos(ctx, bases, deps);
  if (!p.asesores?.length) throw new Error('Indique los asesores elegidos (asesores): ids o nombres del ranking de la vista "asesores".');
  const asesores = resolverAsesores(p.asesores, contactos.ranking);
  const idsAsesor = new Set(asesores.map((a) => a.id));
  const filas = contactos.filas.filter((f) => idsAsesor.has(numero(f.asignado)));
  const ids = filas.map((f) => Number(f.id_lista));

  const bloqueos: string[] = [];
  const advertencias: string[] = [];
  if (!ids.length) bloqueos.push('No hay registros para liberar con estos criterios.');
  if (contactos.repetidas > 0) advertencias.push(`${contactos.repetidas} filas tenían un teléfono repetido: se libera una sola vez (la de fecha de alta más reciente).`);
  if (asesores.some((a) => a.id === 0)) advertencias.push('Se incluyen contactos SIN asesor (asignado = 0).');
  if (asesores.some((a) => /INACTIVO|no es asesor|INEXISTENTE/.test(a.nombre))) {
    advertencias.push('Entre los asesores elegidos hay inactivos, usuarios que no son asesores o inexistentes: confirme que es lo que quiere.');
  }

  const destino = p.destino ?? null;
  let identificador: string | null = null;
  let cuposPorCrear = 0;
  if (!destino) {
    bloqueos.push('Falta el destino: pregunte al usuario si los contactos van a un identificador NUEVO (destino="nuevo") o a uno EXISTENTE (destino="existente" + identificador_existente).');
  } else if (destino === 'nuevo') {
    if (p.identificador_existente) bloqueos.push('Con destino "nuevo" no se indica identificador_existente.');
    try {
      identificador = construirIdentificador({ hoy: ctx.hoy, prefijo: ctx.banco.prefijo, cantidad: ids.length, predictivo: false, nombre: p.nombre_identificador });
      if (identificador.length > MAX_IDENTIFICADOR) throw new Error(`El identificador no puede superar ${MAX_IDENTIFICADOR} caracteres.`);
    } catch (e: any) {
      bloqueos.push(e.message);
      identificador = null;
    }
  } else {
    if (p.nombre_identificador) bloqueos.push('Con destino "existente" no se indica nombre_identificador (use identificador_existente).');
    identificador = (p.identificador_existente ?? '').trim() || null;
    if (!identificador) bloqueos.push('Con destino "existente" indique identificador_existente.');
    else if (identificador.length > MAX_IDENTIFICADOR) {
      bloqueos.push(`El identificador no puede superar ${MAX_IDENTIFICADOR} caracteres.`);
      identificador = null;
    }
  }
  if (identificador && ids.length) {
    const [c, r, f] = await Promise.all([
      deps.consultar('SELECT COUNT(*) AS n FROM notas_registros_cupos WHERE id_banco = ? AND id_identificador = ?', [ctx.banco.id, identificador]),
      deps.consultar('SELECT COUNT(*) AS n FROM notas_registros WHERE banco = ? AND identificador = ?', [ctx.banco.id, identificador]),
      deps.consultar(SQL_CUPOS_FALTANTES_CONTAR, [ctx.banco.id, identificador])
    ]);
    const cupos = numero(c.rows[0]?.n);
    const registros = numero(r.rows[0]?.n);
    cuposPorCrear = numero(f.rows[0]?.n);
    if (destino === 'nuevo') {
      if (cupos > 0) bloqueos.push(`Ya existen ${cupos} cupos para el identificador "${identificador}": crearlos de nuevo los duplicaría. Use otro nombre o destino "existente".`);
      if (registros > 0) advertencias.push(`Ya hay ${registros} registros con el identificador "${identificador}"; los liberados se sumarían a ese lote.`);
    } else if (cupos === 0 && registros === 0) {
      bloqueos.push(`El identificador "${identificador}" no existe en el banco ${ctx.banco.id} (ni en cupos ni en contactos). Revise el nombre o use destino "nuevo".`);
    }
    if (cuposPorCrear === 0) advertencias.push('No hay cupos por crear (todos los asesores activos ya tienen cupo para este identificador, o no hay asesores tipo 6 activos).');
  }

  const firma = {
    u: userId, t: 'por_ventas', b: ctx.banco.id, d: ctx.desde, h: ctx.hastaExclusivo, bases, e: ctx.estados,
    a: asesores.map((a) => a.id).sort((x, y) => x - y), dst: destino, n: identificador, ids: hashIds(ids), c: ids.length
  };
  return { ctx, bases, asesores, filas, ids, repetidas: contactos.repetidas, destino, identificador, cuposPorCrear, bloqueos, advertencias, firma };
};

const resumenPlan = (plan: PlanVentas) => ({
  banco: `${plan.ctx.banco.id} ${plan.ctx.banco.nombre}${plan.ctx.banco.prefijo ? ` (${plan.ctx.banco.prefijo})` : ''}`,
  zona_horaria: REPORT_TIMEZONE,
  filtros: {
    fecha_alta: `${plan.ctx.desde} a ${plan.ctx.hastaExclusivo} (exclusivo)`,
    telefono: '10 dígitos',
    estados_pedidos: nombresEstados(plan.ctx),
    estados_nunca_se_liberan: ESTADOS_PROHIBIDOS_VENTAS,
    bases: plan.bases
  },
  asesores_elegidos: plan.asesores.map((a) => ({ id: a.id, nombre: a.nombre, contactos: a.cantidad })),
  destino: plan.destino,
  identificador: plan.identificador,
  total_a_reasignar: plan.ids.length,
  efecto_al_confirmar: {
    registros_que_se_liberan: plan.ids.length,
    cupos_que_se_crean_en_0: plan.cuposPorCrear,
    nota: 'Se guarda el estado anterior de cada registro; asignado=0, estado=0, observaciones vacías e identificador (nuevo o existente). Sin Asterisk, modo normal.'
  },
  desglose_a_liberar: {
    por_base: contarPor(plan.filas, (f) => String(f.identificadorOriginal)),
    por_estado: contarPor(plan.filas, (f) => String(f.estado_descripcion ?? f.estado))
  },
  bloqueos: plan.bloqueos,
  advertencias: plan.advertencias
});

// ---------------------------------------------------------------------------
// buscar_base_por_ventas (solo lectura)
// ---------------------------------------------------------------------------
export const handleBuscarBasePorVentas = async (params: VentasParams, userId: string, deps: BaseDeps = defaultDeps): Promise<ToolResult> => {
  try {
    if (params.vista === 'bases') {
      const ctx = await contexto(params, deps);
      const todas = await leerBases(ctx, deps);
      const totalVentas = todas.reduce((s, b) => s + b.ventas, 0);
      const minimo = params.minimo_ventas ?? 1;
      const orden = params.orden ?? 'ventas';
      const tasa = (b: BaseRanking) => (b.contactos ? (100 * b.ventas) / b.contactos : 0);
      const ordenadas = todas
        .filter((b) => b.ventas >= minimo)
        .sort((a, b) =>
          orden === 'tasa' ? tasa(b) - tasa(a) || b.ventas - a.ventas
            : orden === 'disponibles' ? b.disponibles - a.disponibles || b.ventas - a.ventas
              : b.ventas - a.ventas || a.base.localeCompare(b.base)
        );
      const limite = params.limite ?? LIMITE_BASES_POR_DEFECTO;
      const filas = ordenadas.slice(0, limite).map((b, i) => ({
        n: i + 1,
        base: b.base,
        ventas: b.ventas,
        pct_del_total_de_ventas: redondear(totalVentas ? (100 * b.ventas) / totalVentas : 0),
        contactos_totales: b.contactos,
        tasa_venta_pct: redondear(tasa(b)),
        disponibles: b.disponibles,
        asesores_con_disponibles: b.asesores
      }));
      return texto('🔎 [MVEVIP MCP] Bases que más venden (SOLO LECTURA, no se modificó nada):', {
        banco: `${ctx.banco.id} ${ctx.banco.nombre}`,
        fecha_alta: `${ctx.desde} a ${ctx.hastaExclusivo} (exclusivo)`,
        criterio_ventas: 'estado 7 (Venta Realizada), fijo; teléfono de 10 dígitos',
        estados_para_disponibles: nombresEstados(ctx),
        total_ventas: totalVentas,
        bases_con_ventas: todas.length,
        bases_mostradas: filas.length,
        orden,
        ranking: filas,
        siguiente_paso:
          'Muestre el ranking numerado al usuario y pregunte cuáles usar (por número, o criterios como "las 5 con mejor tasa"; también puede pedir otros estados). ' +
          'Luego llame de nuevo con vista="asesores" y bases=[nombres EXACTOS de la columna base]. "disponibles" cuenta los contactos en los estados pedidos (sin quitar teléfonos repetidos).'
      });
    }

    if (params.vista === 'asesores') {
      const ctx = await contexto(params, deps);
      const bases = validarBases(params.bases, await leerBases(ctx, deps));
      const c = await leerContactos(ctx, bases, deps);
      return texto('🔎 [MVEVIP MCP] Asesores que tienen hoy esos contactos (SOLO LECTURA, no se modificó nada):', {
        banco: `${ctx.banco.id} ${ctx.banco.nombre}`,
        fecha_alta: `${ctx.desde} a ${ctx.hastaExclusivo} (exclusivo)`,
        bases,
        estados: nombresEstados(ctx),
        estados_nunca_se_liberan: ESTADOS_PROHIBIDOS_VENTAS,
        contactos_unicos: c.filas.length,
        telefonos_repetidos_descartados: c.repetidas,
        por_estado: contarPor(c.filas, (f) => String(f.estado_descripcion ?? f.estado)),
        ranking_asesores: c.ranking.map((a, i) => ({ n: i + 1, id: a.id, asesor: a.nombre, contactos: a.cantidad })),
        siguiente_paso:
          'Muestre el ranking numerado y pregunte qué asesores usar (y si quiere agregar otros estados). Luego llame con vista="resumen", las mismas bases y estados, ' +
          'asesores=[ids del ranking] y el destino (destino="nuevo" con nombre_identificador opcional, o destino="existente" con identificador_existente). Pregunte siempre el destino.'
      });
    }

    const plan = await calcularPlan(params, userId, deps);
    const aplicable = plan.bloqueos.length === 0;
    const cod = aplicable ? generarCodigo(deps.secreto(), plan.firma, deps.ahora().getTime()) : undefined;
    return texto('🔎 [MVEVIP MCP] Vista previa de base por ventas (NO se ha modificado nada):', {
      ...resumenPlan(plan),
      puede_aplicarse: aplicable,
      codigo_confirmacion: cod?.codigo,
      codigo_vence: cod?.vence,
      siguiente_paso: aplicable
        ? 'Muestre este resumen al usuario y pida su confirmación EXPLÍCITA. Solo con su "sí/confirmo" llame a aplicar_base_por_ventas con los mismos parámetros (sin vista) y codigo_confirmacion.'
        : 'No se puede aplicar todavía: resuelva los bloqueos (cambie parámetros o pregunte al usuario) y vuelva a pedir el resumen.'
    });
  } catch (error: any) {
    return falla(`No se pudo preparar la búsqueda de base por ventas: ${error?.message || String(error)}`);
  }
};

// ---------------------------------------------------------------------------
// aplicar_base_por_ventas (escritura)
// ---------------------------------------------------------------------------
export const handleAplicarBasePorVentas = async (params: AplicarVentasParams, userId: string, deps: BaseDeps = defaultDeps): Promise<ToolResult> => {
  try {
    const plan = await calcularPlan(params, userId, deps);
    const vista = (extra: Record<string, unknown>) => {
      const aplicable = plan.bloqueos.length === 0;
      const cod = aplicable ? generarCodigo(deps.secreto(), plan.firma, deps.ahora().getTime()) : undefined;
      return { ...extra, ...resumenPlan(plan), puede_aplicarse: aplicable, codigo_confirmacion: cod?.codigo, codigo_vence: cod?.vence };
    };
    if (plan.bloqueos.length) return texto('⚠️ [MVEVIP MCP] NO se aplicó nada:', vista({ aplicado: false }));
    const v = validarCodigo(deps.secreto(), plan.firma, params.codigo_confirmacion, deps.ahora().getTime());
    if (!v.ok) return texto('⚠️ [MVEVIP MCP] NO se aplicó nada. Revise la nueva vista previa y confirme de nuevo:', vista({ aplicado: false, motivo: v.motivo }));

    const identificador = plan.identificador!;
    const bancoId = plan.ctx.banco.id;
    const usuario = await deps.usuarioMcp(userId);
    const fechaHora = fechaHoraEcuador(deps.ahora());
    const idsAsesor = plan.asesores.map((a) => a.id);
    const filtrosJson = JSON.stringify({
      origen: 'por_ventas', banco: bancoId, desde: plan.ctx.desde, hasta_exclusivo: plan.ctx.hastaExclusivo, bases: plan.bases, estados: plan.ctx.estados,
      asesores: idsAsesor, destino: plan.destino
    });

    const resultado = await deps.transaccion(async (tx) => {
      let cuposEsperados: number;
      if (plan.destino === 'nuevo') {
        const dup = await tx.consultar('SELECT COUNT(*) AS n FROM notas_registros_cupos WHERE id_banco = ? AND id_identificador = ?', [bancoId, identificador]);
        if (numero(dup[0]?.n) > 0) throw new Error(`Ya existen cupos para "${identificador}"; no se aplicó nada.`);
        cuposEsperados = numero((await tx.consultar(SQL_CONTAR_CUPOS_USUARIOS))[0]?.n);
      } else {
        cuposEsperados = numero((await tx.consultar(SQL_CUPOS_FALTANTES_CONTAR, [bancoId, identificador]))[0]?.n);
      }

      // Guarda: lo que se va a liberar sigue en las bases, estados y asesores elegidos (nunca una venta ni un estado prohibido).
      let vigentes = 0;
      for (const parte of lotes(plan.ids)) {
        const r = await tx.consultar(sqlGuardia(parte.length, plan.bases.length, plan.ctx.estados.length, idsAsesor.length), [
          bancoId, ...parte, ...plan.ctx.estados, ...plan.bases, ...idsAsesor
        ]);
        vigentes += numero(r[0]?.n);
      }
      if (vigentes !== plan.ids.length) {
        throw new Error(`Solo ${vigentes} de ${plan.ids.length} contactos siguen cumpliendo los criterios; los datos cambiaron. No se aplicó nada.`);
      }

      const lote = await tx.ejecutar(SQL_LOTE_INSERT, [fechaHora, userId, usuario, 'liberar', bancoId, identificador, plan.ids.length, cuposEsperados, null, filtrosJson]);
      let historial = 0;
      for (const parte of lotes(plan.ids)) {
        historial += (await tx.ejecutar(sqlHistorial(parte.length), [lote.insertId, fechaHora, bancoId, ...parte])).affectedRows;
      }
      if (historial !== plan.ids.length) {
        throw new Error(`El historial (${historial}) no coincide con los contactos a liberar (${plan.ids.length}); no se aplicó nada.`);
      }
      let actualizados = 0;
      for (const parte of lotes(plan.ids)) {
        actualizados += (await tx.ejecutar(sqlLiberar(parte.length), [identificador, bancoId, ...parte])).affectedRows;
      }
      const cupos =
        plan.destino === 'nuevo'
          ? (await tx.ejecutar(SQL_CUPOS_INSERT, [bancoId, identificador])).affectedRows
          : (await tx.ejecutar(SQL_CUPOS_INSERT_FALTANTES, [bancoId, identificador, bancoId, identificador])).affectedRows;
      return { actualizados, cupos, idLote: lote.insertId };
    });

    deps.log(
      `[AUDIT] ${JSON.stringify({
        accion: 'aplicar_base_por_ventas', usuario: userId, id_lote: resultado.idLote, banco: bancoId, identificador, destino: plan.destino,
        bases: plan.bases, estados: plan.ctx.estados, asesores: idsAsesor, registros: plan.ids.length, filas_actualizadas: resultado.actualizados,
        cupos_creados: resultado.cupos, ids_hash: hashIds(plan.ids), primer_id: plan.ids[0], ultimo_id: plan.ids[plan.ids.length - 1]
      })}`
    );
    return texto('✅ [MVEVIP MCP] Base por ventas liberada:', {
      aplicado: true,
      identificador,
      destino: plan.destino,
      banco: `${plan.ctx.banco.id} ${plan.ctx.banco.nombre}`,
      id_lote: resultado.idLote,
      registros_liberados: plan.ids.length,
      filas_actualizadas: resultado.actualizados,
      cupos_creados: resultado.cupos,
      nota: `Los valores anteriores de cada registro quedaron en las columnas ...Anterior y en el historial (lote ${resultado.idLote}); consúltelo con historial_base. Para dar cupo a los asesores use asignar_base_usuario.`
    });
  } catch (error: any) {
    return falla(`No se aplicó la liberación (se revirtió cualquier cambio): ${error?.message || String(error)}`);
  }
};
