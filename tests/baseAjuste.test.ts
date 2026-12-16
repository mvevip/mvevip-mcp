import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BaseDeps, FilaBase, SQL_CUPOS_INSERT, SQL_LOTE_INSERT, SQL_PREDICTIVO_LIMPIAR, buildGuardia, evaluarLlamadas, evaluarSinLlamadas, handleAplicarBase,
  handleBuscarBase, normalizarFiltro, sqlPredictivo
} from '../src/mcp/tools/baseTool';
import { SQL_ASESORES_TIPO6, SQL_CUPOS_FALTANTES_CONTAR, SQL_CUPOS_INSERT_FALTANTES } from '../src/mcp/tools/baseComun';
import { BuscarBaseInputSchema } from '../src/mcp/types';
import { LlamadasPorTelefono } from '../src/services/asteriskClient';

const NOW = new Date('2026-12-16T17:00:00Z');
const SECRETO = 's'.repeat(40);
const CATALOGO = [
  [0, 'Sin Contactar'], [2, 'No Contesta'], [3, 'Apagado'], [4, 'Interesado'], [5, 'No interesado'], [7, 'Venta Realizada'],
  [10, 'Bloqueado'], [26, 'Venta Anterior'], [27, 'Detener Contacto'], [30, 'Ventas Sin Cupo'], [35, 'Pendiente Habilitacion']
].map(([id_estados, descripcion]) => ({ id_estados, descripcion }));
// Asesores del plan del 10-dic: activos, inactivos y un usuario que no es asesor (tipo 2)
const USUARIOS = [
  { id_usuario: 64, nombres: 'ZHINDON CARMEN ', tipo: 6, estado: 0 }, { id_usuario: 147, nombres: 'PENA DANIEL', tipo: 6, estado: 0 },
  { id_usuario: 200, nombres: 'LOPEZ ANA', tipo: 6, estado: 1 }, { id_usuario: 201, nombres: 'LOPEZ LUIS', tipo: 6, estado: 0 },
  { id_usuario: 300, nombres: 'ADMIN', tipo: 2, estado: 0 }
];
const fila = (id: number, tel: string, asignado: number, estado = 2, fecha = '2026-12-01 10:00:00'): FilaBase => ({
  id_lista: id, identificador: '2026-12-01 DIN-1000', identificadorOriginal: '2026-11-17 VIS-1244', documento: null, nombres: 'X', telefono: tel, estado,
  estado_descripcion: estado === 2 ? 'No Contesta' : 'Apagado', ciudad: 'QUITO', asignado, fecha_alta: fecha
});
const FILAS = [
  fila(1, '0991111111', 64), fila(2, '0991111112', 64, 3), fila(3, '0991111113', 147), fila(4, '0991111114', 0), fila(5, '0991111115', 999), fila(6, '0991111116', 300)
];

interface Opciones { cupos?: number; registros?: number; faltantes?: number; guardiaCorta?: boolean }
function crearDeps(filas: FilaBase[] = FILAS, llamadas: LlamadasPorTelefono = new Map(), op: Opciones = {}) {
  const consultas: Array<{ sql: string; values: Array<string | number> }> = [];
  const escrituras: Array<{ sql: string; values: Array<string | number | null> }> = [];
  let asterisk = 0;
  const deps: BaseDeps = {
    consultar: async (sql, values = []) => {
      consultas.push({ sql, values });
      if (/FROM notas_registros_estados ORDER/.test(sql)) return { rows: CATALOGO, truncated: false };
      if (/FROM notas_registros_bancos/.test(sql)) return { rows: [{ id_banco: 2, banco: 'DINERS', prefijo: 'DIN' }], truncated: false };
      if (sql === SQL_ASESORES_TIPO6) return { rows: USUARIOS.filter((u) => u.tipo === 6), truncated: false };
      if (/FROM usuarios WHERE id_usuario IN/.test(sql)) return { rows: USUARIOS.filter((u) => values.includes(u.id_usuario)), truncated: false };
      if (/FROM notas_registros R/.test(sql)) return { rows: filas, truncated: false };
      if (sql === SQL_CUPOS_FALTANTES_CONTAR) return { rows: [{ n: op.faltantes ?? 39 }], truncated: false };
      if (/FROM usuarios WHERE tipo = 6 AND estado = 0/.test(sql)) return { rows: [{ n: 39 }], truncated: false };
      if (/FROM notas_registros_cupos WHERE id_banco/.test(sql)) return { rows: [{ n: op.cupos ?? 0 }], truncated: false };
      if (/WHERE predictivo = 1/.test(sql)) return { rows: [{ n: 761 }], truncated: false };
      if (/FROM notas_registros WHERE banco/.test(sql)) return { rows: [{ n: op.registros ?? 0 }], truncated: false };
      throw new Error(`consulta no prevista: ${sql}`);
    },
    llamadas: async () => { asterisk++; return llamadas; },
    transaccion: async (fn) => fn({
      ejecutar: async (sql, values = []) => {
        escrituras.push({ sql, values });
        if (sql === SQL_LOTE_INSERT) return { affectedRows: 1, insertId: 55 };
        if (sql.startsWith('INSERT INTO mcp_base_historial')) return { affectedRows: values.length - 3, insertId: 0 };
        if (sql === SQL_CUPOS_INSERT) return { affectedRows: 39, insertId: 0 };
        if (sql === SQL_CUPOS_INSERT_FALTANTES) return { affectedRows: op.faltantes ?? 39, insertId: 0 };
        if (sql === SQL_PREDICTIVO_LIMPIAR) return { affectedRows: 761, insertId: 0 };
        return { affectedRows: values.length - 2, insertId: 0 };
      },
      consultar: async (sql) => {
        if (/AND id_lista IN/.test(sql)) {
          const n = (sql.match(/id_lista IN \(([?,]+)\)/)![1].length + 1) / 2;
          return [{ n: op.guardiaCorta ? n - 1 : n }];
        }
        if (sql === SQL_CUPOS_FALTANTES_CONTAR) return [{ n: op.faltantes ?? 39 }];
        if (/predictivo = 1/.test(sql)) return [{ n: 761 }];
        if (/FROM usuarios/.test(sql)) return [{ n: 39 }];
        return [{ n: op.cupos ?? 0 }];
      }
    }),
    usuarioMcp: async () => 'cmino',
    ahora: () => NOW,
    secreto: () => SECRETO,
    log: () => undefined
  };
  return { deps, consultas, escrituras, asterisk: () => asterisk };
}
const payload = (r: { content: Array<{ text: string }> }) => JSON.parse(/```json\n([\s\S]*)\n```/.exec(r.content[0].text)![1]);
const P = { fecha_desde: '2026-12-01', fecha_hasta: '2026-12-15', destino: 'nuevo' as const };
const llamadasCon = (m: Record<string, number>): LlamadasPorTelefono =>
  new Map(Object.entries(m).map(([t, b]) => [t, { llamadas: 1, duracion: b + 5, billsec: b, ultima_llamada: '2026-12-02 10:00:00' }]));

test('criterio_llamadas: sin_registro_y_ceros libera N/A y 0 s; solo_sin_registro solo los N/A', () => {
  const filas = [fila(1, '0990000001', 64), fila(2, '0990000002', 64), fila(3, '0990000003', 64)];
  const ll = llamadasCon({ '0990000002': 0, '0990000003': 50 }); // 1 = sin registro; 2 = 0 s; 3 = 50 s
  assert.deepEqual(evaluarLlamadas(filas, ll, 0, true).liberables.map((f) => f.id_lista), [1, 2]);
  const solo = evaluarLlamadas(filas, ll, 0, true, true);
  assert.deepEqual(solo.liberables.map((f) => f.id_lista), [1]);
  assert.equal(solo.stats.con_llamadas_sobre_el_umbral, 2);
});

test('buscar_base con solo_sin_registro no libera los de 0 s y lo explica en el resumen', async () => {
  const { deps } = crearDeps([fila(1, '0990000001', 64), fila(2, '0990000002', 64)], llamadasCon({ '0990000002': 0 }));
  const p = payload(await handleBuscarBase({ ...P, criterio_llamadas: 'solo_sin_registro' }, '1', deps));
  assert.equal(p.resultado.a_liberar, 1);
  assert.match(p.asterisk.criterio, /SIN ningún registro/);
  const d = payload(await handleBuscarBase({ ...P }, '1', crearDeps([fila(1, '0990000001', 64), fila(2, '0990000002', 64)], llamadasCon({ '0990000002': 0 })).deps));
  assert.equal(d.resultado.a_liberar, 2);
});

test('solo_sin_registro rechaza billsec_max e incluir_sin_registro=false', async () => {
  const { deps } = crearDeps();
  const a = await handleBuscarBase({ ...P, criterio_llamadas: 'solo_sin_registro', billsec_max: 10 }, '1', deps);
  assert.match(a.content[0].text, /billsec_max no aplica/);
  const b = await handleBuscarBase({ ...P, criterio_llamadas: 'solo_sin_registro', incluir_sin_registro: false }, '1', deps);
  assert.match(b.content[0].text, /contradice/);
});

test('con asesores y sin con_llamadas: pide la respuesta y no busca nada', async () => {
  const { deps, consultas, asterisk } = crearDeps();
  const r = await handleBuscarBase({ ...P, asesores: ['zhindon'] }, '1', deps);
  assert.notEqual(r.isError, true);
  const p = payload(r);
  assert.equal(p.falta_respuesta, 'con_llamadas');
  assert.match(p.pregunta, /con_llamadas/);
  assert.equal(consultas.length, 0);
  assert.equal(asterisk(), 0);
  const ap = await handleAplicarBase({ ...P, asesores: ['zhindon'], codigo_confirmacion: 'x'.repeat(20) }, '1', deps);
  assert.equal(ap.isError, true);
});

test('con_llamadas=false con asesores: lista directa de notas_registros, sin Asterisk, solo de esos asesores', async () => {
  const { deps, consultas, asterisk } = crearDeps();
  const p = payload(await handleBuscarBase({ ...P, asesores: ['zhindon carmen', 147], con_llamadas: false, estados_incluir: ['No Contesta', 'Apagado'] }, '1', deps));
  assert.equal(asterisk(), 0);
  const q = consultas.find((c) => /FROM notas_registros R/.test(c.sql))!;
  assert.match(q.sql, /R\.asignado IN \(\?,\?\)/);
  assert.deepEqual(q.values.slice(-2), [64, 147]);
  assert.equal(p.resultado.a_liberar, FILAS.length); // el servidor devuelve lo que la consulta filtró; la fila no se filtra de nuevo en memoria
  assert.deepEqual(p.filtros.asesores, [{ id: 64, nombre: 'ZHINDON CARMEN' }, { id: 147, nombre: 'PENA DANIEL' }]);
  assert.equal(p.asterisk.consulta, 'No se consulta Asterisk (con_llamadas=false)');
  assert.match(p.advertencias.join(' '), /Sin consultar Asterisk/);
  assert.equal(p.puede_aplicarse, true);
});

test('con_llamadas=false sin asesores se rechaza (liberaría todo el rango)', async () => {
  const { deps } = crearDeps();
  const r = await handleBuscarBase({ ...P, con_llamadas: false }, '1', deps);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /solo se permite junto con asesores/);
});

test('asesores: nombre ambiguo o desconocido es error; los inactivos (tipo 6) sí se aceptan', async () => {
  const { deps } = crearDeps();
  assert.match((await handleBuscarBase({ ...P, asesores: ['lopez'], con_llamadas: false }, '1', deps)).content[0].text, /ambiguo/);
  assert.match((await handleBuscarBase({ ...P, asesores: ['nadie'], con_llamadas: false }, '1', deps)).content[0].text, /no está en los asesores tipo 6/);
  assert.match((await handleBuscarBase({ ...P, asesores: [300], con_llamadas: false }, '1', deps)).content[0].text, /no está en los asesores tipo 6/); // no es tipo 6
  const ok = payload(await handleBuscarBase({ ...P, asesores: ['lopez ana'], con_llamadas: false }, '1', deps));
  assert.deepEqual(ok.filtros.asesores, [{ id: 200, nombre: 'LOPEZ ANA (asesor INACTIVO)' }]);
});

test('ver_asesores: desglose por asesor actual con rótulos de sin asesor, inexistente y no es asesor', async () => {
  const { deps } = crearDeps();
  const p = payload(await handleBuscarBase({ ...P, asesores: [64, 147], con_llamadas: false, ver_asesores: true }, '1', deps));
  const por = p.desglose_a_liberar.por_asesor_actual.map((a: any) => a.asesor);
  assert.deepEqual(por.slice(0, 1), ['ZHINDON CARMEN']);
  assert.ok(por.includes('SIN ASESOR (asignado = 0)'));
  assert.ok(por.includes('USUARIO INEXISTENTE (id 999)'));
  assert.ok(por.includes('ADMIN (no es asesor, tipo 2)'));
  const sin = payload(await handleBuscarBase({ ...P, asesores: [64], con_llamadas: false }, '1', deps));
  assert.equal(sin.desglose_a_liberar.por_asesor_actual, undefined);
});

test('un teléfono repetido se libera una sola vez (fecha de alta más reciente)', async () => {
  const filas = [fila(1, '0993333333', 64, 2, '2026-12-01 08:00:00'), fila(2, '0993333333', 64, 2, '2026-12-09 08:00:00'), fila(3, '0994444444', 64)];
  const { deps } = crearDeps(filas);
  const p = payload(await handleBuscarBase({ ...P, asesores: [64], con_llamadas: false }, '1', deps));
  assert.equal(p.resultado.a_liberar, 2);
  assert.equal(p.muestra[0].id_lista, 2);
  assert.match(p.advertencias.join(' '), /teléfono repetido/);
});

test('exclusión por defecto: 7, 10, 26, 27, 30 y 35', async () => {
  const { deps, consultas } = crearDeps();
  const p = payload(await handleBuscarBase({ ...P }, '1', deps));
  assert.deepEqual(p.filtros.estados, { excluidos: [7, 10, 26, 27, 30, 35] });
  const q = consultas.find((c) => /FROM notas_registros R/.test(c.sql))!;
  assert.match(q.sql, /NOT IN \(\?,\?,\?,\?,\?,\?\)/);
});

test('aplicar_base con asesores y sin Asterisk libera igual que hoy y guarda el modo en el lote; otro asesor invalida el código', async () => {
  const { deps, escrituras, asterisk } = crearDeps();
  const params = { ...P, asesores: [64], con_llamadas: false, estados_incluir: ['No Contesta'] as string[] };
  const prev = payload(await handleBuscarBase(params, '1', deps));
  const r = payload(await handleAplicarBase({ ...params, codigo_confirmacion: prev.codigo_confirmacion }, '1', deps));
  assert.equal(r.aplicado, true);
  assert.equal(asterisk(), 0);
  const lote = escrituras.find((e) => e.sql === SQL_LOTE_INSERT)!;
  const filtros = JSON.parse(String(lote.values[9]));
  assert.equal(filtros.con_llamadas, false);
  assert.deepEqual(filtros.filtro.asesores, [64]);
  const lib = escrituras.find((e) => e.sql.startsWith('UPDATE notas_registros SET asignadoAnterior'))!;
  assert.match(lib.sql, /asignado=0, estado=0, observaciones=''/);
  const otro = payload(await handleAplicarBase({ ...params, asesores: [147], codigo_confirmacion: prev.codigo_confirmacion }, '1', deps));
  assert.equal(otro.aplicado, false);
});

test('evaluarSinLlamadas libera todo y esquema Zod acepta los parámetros nuevos', () => {
  const e = evaluarSinLlamadas(FILAS);
  assert.equal(e.stats.a_liberar, FILAS.length);
  assert.equal(BuscarBaseInputSchema.safeParse({ ...P, asesores: ['a', 5], con_llamadas: false, ver_asesores: true, criterio_llamadas: 'solo_sin_registro' }).success, true);
  assert.equal(BuscarBaseInputSchema.safeParse({ ...P, criterio_llamadas: 'otro' }).success, false);
});

// ---------------------------------------------------------------------------
// Paso B: destino y modo_predictivo
// ---------------------------------------------------------------------------
const SIN_DESTINO = { fecha_desde: '2026-12-01', fecha_hasta: '2026-12-15' };
const ASES = { asesores: [64], con_llamadas: false, estados_incluir: ['No Contesta'] as string[] };

test('modo normal sin destino: bloquea, pregunta y no da código (ni aplica)', async () => {
  const { deps, escrituras } = crearDeps();
  const p = payload(await handleBuscarBase({ ...SIN_DESTINO, ...ASES }, '1', deps));
  assert.equal(p.puede_aplicarse, false);
  assert.equal(p.codigo_confirmacion, undefined);
  assert.match(p.bloqueos.join(' '), /Falta el destino/);
  const a = payload(await handleAplicarBase({ ...SIN_DESTINO, ...ASES, codigo_confirmacion: 'x'.repeat(20) }, '1', deps));
  assert.equal(a.aplicado, false);
  assert.equal(escrituras.length, 0);
});

test('predictivo sin modo_predictivo bloquea; destino con predictivo y modo_predictivo en normal también', async () => {
  const { deps } = crearDeps();
  const a = payload(await handleBuscarBase({ ...SIN_DESTINO, ...ASES, para_predictivo: true }, '1', deps));
  assert.match(a.bloqueos.join(' '), /Falta modo_predictivo/);
  const b = payload(await handleBuscarBase({ ...SIN_DESTINO, ...ASES, para_predictivo: true, modo_predictivo: 'agregar', destino: 'nuevo' }, '1', deps));
  assert.match(b.bloqueos.join(' '), /no aplican al predictivo/);
  const c = payload(await handleBuscarBase({ ...P, ...ASES, modo_predictivo: 'agregar' }, '1', deps));
  assert.match(c.bloqueos.join(' '), /solo aplica con para_predictivo/);
});

test('destino nuevo: bloquea si ya hay cupos con ese nombre y sugiere agregar_a_existente', async () => {
  const { deps } = crearDeps(FILAS, new Map(), { cupos: 40 });
  const p = payload(await handleBuscarBase({ ...P, ...ASES, nombre_identificador: '2026-12-03 DIN-1000' }, '1', deps));
  assert.equal(p.puede_aplicarse, false);
  assert.match(p.bloqueos.join(' '), /agregar_a_existente/);
});

test('agregar_a_existente: debe existir; crea solo los cupos que faltan (NOT EXISTS) y no toca los existentes', async () => {
  const base = { ...SIN_DESTINO, ...ASES, destino: 'agregar_a_existente' as const };
  const noExiste = payload(await handleBuscarBase({ ...base, identificador_existente: '2026-12-03 DIN-1000' }, '1', crearDeps().deps));
  assert.match(noExiste.bloqueos.join(' '), /no existe en el banco 2/);
  const sinNombre = payload(await handleBuscarBase(base, '1', crearDeps().deps));
  assert.match(sinNombre.bloqueos.join(' '), /identificador_existente/);
  const conNombre = payload(await handleBuscarBase({ ...base, identificador_existente: 'X', nombre_identificador: 'Y' }, '1', crearDeps(FILAS, new Map(), { cupos: 40 }).deps));
  assert.match(conNombre.bloqueos.join(' '), /no se indica nombre_identificador/);

  const { deps, escrituras } = crearDeps(FILAS, new Map(), { cupos: 40, faltantes: 3 });
  const params = { ...base, identificador_existente: '2026-12-03 DIN-1000' };
  const prev = payload(await handleBuscarBase(params, '1', deps));
  assert.equal(prev.puede_aplicarse, true);
  assert.equal(prev.identificador_nuevo, '2026-12-03 DIN-1000');
  assert.equal(prev.efecto_al_confirmar.cupos_que_se_crean, 3);
  const r = payload(await handleAplicarBase({ ...params, codigo_confirmacion: prev.codigo_confirmacion }, '1', deps));
  assert.equal(r.aplicado, true);
  assert.equal(r.cupos_creados, 3);
  assert.equal(r.destino, 'agregar_a_existente');
  const ins = escrituras.find((e) => e.sql === SQL_CUPOS_INSERT_FALTANTES)!;
  assert.deepEqual(ins.values, [2, '2026-12-03 DIN-1000', 2, '2026-12-03 DIN-1000']);
  assert.equal(escrituras.some((e) => e.sql === SQL_CUPOS_INSERT), false);
  const lote = escrituras.find((e) => e.sql === SQL_LOTE_INSERT)!;
  assert.equal(lote.values[7], 3);
  assert.equal(JSON.parse(String(lote.values[9])).destino, 'agregar_a_existente');
  assert.equal(lote.values[5], '2026-12-03 DIN-1000');
});

test('predictivo reemplazar: desmarca los actuales y marca estos (como hoy)', async () => {
  const { deps, escrituras } = crearDeps();
  const params = { ...SIN_DESTINO, ...ASES, para_predictivo: true, modo_predictivo: 'reemplazar' as const };
  const prev = payload(await handleBuscarBase(params, '1', deps));
  assert.equal(prev.puede_aplicarse, true);
  assert.equal(prev.efecto_al_confirmar.predictivos_actuales_que_se_desmarcan, 761);
  const r = payload(await handleAplicarBase({ ...params, codigo_confirmacion: prev.codigo_confirmacion }, '1', deps));
  assert.equal(r.predictivos_desmarcados, 761);
  assert.equal(r.modo_predictivo, 'reemplazar');
  assert.ok(escrituras.some((e) => e.sql === SQL_PREDICTIVO_LIMPIAR));
  assert.equal(escrituras.find((e) => e.sql === SQL_LOTE_INSERT)!.values[8], 761);
});

test('predictivo agregar: no desmarca nada, usa AAAA-MM-DD SIGLA-PREDICTIVO y no crea cupos', async () => {
  const { deps, escrituras } = crearDeps();
  const params = { ...SIN_DESTINO, ...ASES, para_predictivo: true, modo_predictivo: 'agregar' as const };
  const prev = payload(await handleBuscarBase(params, '1', deps));
  assert.equal(prev.identificador_nuevo, '2026-12-16 DIN-PREDICTIVO');
  assert.equal(prev.efecto_al_confirmar.predictivos_actuales_que_se_desmarcan, 0);
  assert.equal(prev.efecto_al_confirmar.predictivos_actuales_que_se_mantienen, 761);
  const r = payload(await handleAplicarBase({ ...params, codigo_confirmacion: prev.codigo_confirmacion }, '1', deps));
  assert.equal(r.aplicado, true);
  assert.equal(r.predictivos_desmarcados, 0);
  assert.equal(escrituras.some((e) => e.sql === SQL_PREDICTIVO_LIMPIAR), false);
  assert.ok(escrituras.some((e) => e.sql === sqlPredictivo(FILAS.length)));
  assert.equal(escrituras.some((e) => e.sql === SQL_CUPOS_INSERT || e.sql === SQL_CUPOS_INSERT_FALTANTES), false);
  assert.equal(escrituras.find((e) => e.sql === SQL_LOTE_INSERT)!.values[8], 0);
  // el modo entra en el código: cambiar de agregar a reemplazar lo invalida
  const otro = payload(await handleAplicarBase({ ...params, modo_predictivo: 'reemplazar', codigo_confirmacion: prev.codigo_confirmacion }, '1', deps));
  assert.equal(otro.aplicado, false);
});

test('guarda dentro de la transacción: si algún contacto ya no cumple el filtro, no se escribe nada', async () => {
  const { deps, escrituras } = crearDeps(FILAS, new Map(), { guardiaCorta: true });
  const prev = payload(await handleBuscarBase({ ...P, ...ASES }, '1', deps));
  const r = await handleAplicarBase({ ...P, ...ASES, codigo_confirmacion: prev.codigo_confirmacion }, '1', deps);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /siguen cumpliendo los criterios/);
  assert.equal(escrituras.length, 0);
  const f = normalizarFiltro({ ...P, estados_incluir: [2] }, CATALOGO, NOW);
  f.asesores = [64];
  const g = buildGuardia(f, [10, 11]);
  assert.match(g.sql, /banco = \? AND id_lista IN \(\?,\?\) AND estado IN \(\?\) AND asignado IN \(\?\)/);
  assert.deepEqual(g.values, [2, 10, 11, 2, 64]);
  const sinIncluir = buildGuardia(normalizarFiltro({ ...P }, CATALOGO, NOW), [10]);
  assert.match(sinIncluir.sql, /estado NOT IN \(\?,\?,\?,\?,\?,\?\)/);
});
