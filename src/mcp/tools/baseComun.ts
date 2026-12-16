import type { BaseDeps } from './baseTool';

/**
 * Piezas compartidas por buscar_base / aplicar_base y buscar_base_por_ventas / aplicar_base_por_ventas:
 * asesores (ranking, rótulos, resolución por nombre o id), teléfonos repetidos y SQL de cupos.
 * No importa valores de baseTool (solo tipos) para evitar dependencias circulares.
 */

const num = (v: unknown) => Number((v as any) ?? 0) || 0;
const marcas = (n: number) => Array(n).fill('?').join(',');

export const sinAcentos = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// ---------------------------------------------------------------------------
// Teléfonos repetidos
// ---------------------------------------------------------------------------
const marcaTiempo = (v: unknown): number => {
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(String(v ?? '').replace(' ', 'T'));
  return Number.isFinite(t) ? t : 0;
};

/** Un teléfono repetido se libera una sola vez: se conserva la fila con fecha_alta más reciente (a igualdad, el id_lista mayor). */
export const quitarTelefonosRepetidos = <T extends { id_lista: number; telefono: string | null; fecha_alta?: unknown }>(
  filas: T[]
): { filas: T[]; repetidas: number } => {
  const mejor = new Map<string, T>();
  for (const f of filas) {
    const k = String(f.telefono);
    const a = mejor.get(k);
    if (!a || marcaTiempo(f.fecha_alta) > marcaTiempo(a.fecha_alta) || (marcaTiempo(f.fecha_alta) === marcaTiempo(a.fecha_alta) && f.id_lista > a.id_lista)) {
      mejor.set(k, f);
    }
  }
  const unicas = [...mejor.values()].sort((x, y) => x.id_lista - y.id_lista);
  return { filas: unicas, repetidas: filas.length - unicas.length };
};

// ---------------------------------------------------------------------------
// Asesores
// ---------------------------------------------------------------------------
export interface Asesor {
  id: number;
  nombre: string;
  cantidad: number;
}
export type UsuarioBase = { nombres: string | null; tipo: number | null; estado: number | null };

export const sqlUsuarios = (n: number) => `SELECT id_usuario, nombres, tipo, estado FROM usuarios WHERE id_usuario IN (${marcas(n)})`;
export const SQL_ASESORES_TIPO6 = 'SELECT id_usuario, nombres, tipo, estado FROM usuarios WHERE tipo = 6';

export const etiquetaAsesor = (id: number, u: UsuarioBase | undefined): string => {
  if (!id) return 'SIN ASESOR (asignado = 0)';
  if (!u) return `USUARIO INEXISTENTE (id ${id})`;
  const nombre = String(u.nombres ?? '').trim() || `id ${id}`;
  if (num(u.tipo) !== 6) return `${nombre} (no es asesor, tipo ${num(u.tipo)})`;
  if (num(u.estado) !== 0) return `${nombre} (asesor INACTIVO)`;
  return nombre;
};

/** Lee los usuarios por id (en lotes) con la conexión de solo lectura. */
export const cargarUsuarios = async (ids: number[], deps: BaseDeps): Promise<Map<number, UsuarioBase>> => {
  const out = new Map<number, UsuarioBase>();
  const unicos = [...new Set(ids.filter((id) => id > 0))];
  for (let i = 0; i < unicos.length; i += 500) {
    const parte = unicos.slice(i, i + 500);
    const u = await deps.consultar(sqlUsuarios(parte.length), parte, 500);
    for (const x of u.rows) out.set(Number(x.id_usuario), { nombres: x.nombres, tipo: x.tipo, estado: x.estado });
  }
  return out;
};

export const rankingAsesores = (filas: Array<{ asignado: number | null }>, usuarios: Map<number, UsuarioBase>): Asesor[] => {
  const m = new Map<number, number>();
  for (const f of filas) {
    const id = num(f.asignado);
    m.set(id, (m.get(id) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([id, cantidad]) => ({ id, cantidad, nombre: etiquetaAsesor(id, usuarios.get(id)) }))
    .sort((a, b) => b.cantidad - a.cantidad || a.nombre.localeCompare(b.nombre));
};

/** Resuelve la selección del usuario (ids o nombres, parcial y sin acentos) contra una lista. Ambiguo o desconocido = error. */
export const resolverAsesores = (pedidos: Array<string | number>, lista: Asesor[], donde = 'el ranking de asesores'): Asesor[] => {
  const out: Asesor[] = [];
  const problemas: string[] = [];
  for (const p of pedidos) {
    const t = String(p).trim();
    let hallados: Asesor[];
    if (/^\d+$/.test(t)) hallados = lista.filter((a) => a.id === Number(t));
    else {
      const palabras = sinAcentos(t).split(' ').filter(Boolean);
      hallados = palabras.length ? lista.filter((a) => palabras.every((w) => sinAcentos(a.nombre).includes(w))) : [];
    }
    if (hallados.length === 1) {
      if (!out.some((a) => a.id === hallados[0].id)) out.push(hallados[0]);
    } else if (!hallados.length) problemas.push(`"${t}" no está en ${donde}`);
    else problemas.push(`"${t}" es ambiguo: ${hallados.map((a) => `${a.nombre} (id ${a.id})`).join('; ')}`);
  }
  if (problemas.length) throw new Error(`${problemas.join('. ')}. Indique el id o el nombre completo.`);
  return out;
};

export const contarPor = <T>(filas: T[], clave: (f: T) => string, tope = Infinity) => {
  const m = new Map<string, number>();
  for (const f of filas) m.set(clave(f), (m.get(clave(f)) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, tope).map(([valor, cantidad]) => ({ valor, cantidad }));
};

// ---------------------------------------------------------------------------
// Cupos del identificador (destino existente: solo los que faltan)
// ---------------------------------------------------------------------------
export const SQL_CUPOS_FALTANTES_CONTAR =
  'SELECT COUNT(*) AS n FROM usuarios U WHERE U.tipo = 6 AND U.estado = 0 AND NOT EXISTS ' +
  '(SELECT 1 FROM notas_registros_cupos C WHERE C.id_usuario = U.id_usuario AND C.id_banco = ? AND C.id_identificador = ?)';
export const SQL_CUPOS_INSERT_FALTANTES =
  'INSERT INTO notas_registros_cupos (id_usuario, id_banco, id_identificador, cupo) SELECT U.id_usuario, ?, ?, 0 FROM usuarios U ' +
  'WHERE U.tipo = 6 AND U.estado = 0 AND NOT EXISTS ' +
  '(SELECT 1 FROM notas_registros_cupos C WHERE C.id_usuario = U.id_usuario AND C.id_banco = ? AND C.id_identificador = ?)';
