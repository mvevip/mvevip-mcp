import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BaseDeps, SQL_CUPOS_INSERT, SQL_LOTE_INSERT } from '../src/mcp/tools/baseTool';
import {
  ESTADOS_PROHIBIDOS_VENTAS, FilaContacto, SQL_CUPOS_FALTANTES_CONTAR, SQL_CUPOS_INSERT_FALTANTES, buildBasesQuery, buildContactosQuery,
  handleAplicarBasePorVentas, handleBuscarBasePorVentas, quitarTelefonosRepetidos, resolverAsesores, resolverEstadosVentas, sqlGuardia
} from '../src/mcp/tools/baseVentasTool';
import { AplicarBasePorVentasInputSchema, BuscarBasePorVentasInputSchema } from '../src/mcp/types';
import { validateReadOnlySql } from '../src/services/sqlGuard';

const NOW = new Date('2026-12-16T17:00:00Z'); // 16-dic-2026 en Ecuador
const SECRETO = 's'.repeat(40);
const CATALOGO = [
  [0, 'Sin Contactar'], [1, 'Llamar más tarde'], [2, 'No Contesta'], [3, 'Apagado'], [4, 'Interesado'], [5, 'No interesado'], [7, 'Venta Realizada'],
  [10, 'Bloqueado'], [26, 'Venta Anterior'], [27, 'Detener Contacto'], [30, 'Ventas Sin Cupo'], [35, 'Pendiente Habilitacion']
].map(([id_estados, descripcion]) => ({ id_estados, descripcion }));

// Resultados reales del usuario (16-dic, noviembre 2026, banco 2): base, ventas, contactos, disponibles (estados 2 y 3), asesores.
const BASES: Array<[string, number, number, number, number]> = [
  ['2026-11-17 VIS-1244', 26, 1099, 26, 10], ['2026-11-04 DIN-1500', 20, 1319, 17, 8], ['2026-11-17 DISC-1796', 16, 1121, 7, 5],
  ['2026-11-21 DIN-800', 13, 628, 5, 5], ['2026-11-05 DIN-2519', 11, 1024, 15, 10], ['2026-11-09 DIN-500', 10, 357, 8, 7],
  ['2026-11-05 VIS-2623', 8, 747, 108, 23], ['2026-11-10 VISA-2006', 8, 651, 86, 22], ['2026-11-21 DIN-524', 5, 233, 30, 16],
  ['2026-11-04 MASTER-600', 4, 279, 27, 17], ['2026-11-10 DIN-1160', 4, 261, 34, 14], ['2026-11-05 MASTER-939', 4, 164, 27, 12],
  ['2026-11-04 VIS-1200', 4, 458, 59, 19], ['2026-11-23 VIS-1330', 3, 281, 38, 15], ['2026-11-19 DIN-2519-S', 2, 612, 99, 22],
  ['2026-11-19 VIS-2408-S', 2, 204, 43, 19], ['2026-11-27 MAST-634', 1, 183, 41, 16], ['2026-11-27 VIS-1022', 1, 398, 51, 16],
  ['2026-11-27 DIN-1176', 1, 245, 39, 17], ['2026-11-25 VIS-500', 1, 188, 29, 14], ['2026-11-25 DIN-500', 1, 75, 9, 7],
  ['2026-11-17 MASTER-384', 1, 217, 36, 19], ['2026-11-09 VIS-600', 1, 307, 47, 19]
];
// Las 7 bases de la imagen 2 del usuario y los 25 asesores del script 4 (197 contactos en estados 2 y 3).
const ELEGIDAS = ['2026-11-17 VIS-1244', '2026-11-21 DIN-800', '2026-11-05 DIN-2519', '2026-11-09 DIN-500', '2026-11-10 VISA-2006', '2026-11-21 DIN-524', '2026-11-05 MASTER-939'];
const ASESORES: Array<[number, string, number]> = [
  [64, 'ZHINDON CARMEN', 20], [147, 'PENA DANIEL', 16], [155, 'CORDOVA KAREN', 15], [352, 'MONTES ESCOBAR ROSELYN', 12], [249, 'MARTINEZ NATALIA', 12],
  [248, 'ALAYON JOSE', 11], [17, 'CHASI WILSON', 10], [410, 'ANDARA RUIZ NURY DE JESUS', 10], [77, 'PROANO MISHELLE', 10], [15, 'CEVALLOS ERIKA ', 10],
  [93, 'SANGUCHO HENRY', 9], [129, 'MARTINEZ GALAN EVELIN', 9], [153, 'NUNEZ DAVID', 8], [26, 'LEDEZMA JESUJE', 7], [59, 'TOAPANTA PAOLA ', 5],
  [23, 'ESPINOZA RUTH ', 5], [392, 'SIMBANA VILLACIS KENNY MATHIAS', 5], [46, 'SALAZAR SILVIA', 4], [180, 'MINDA ARIANNY', 4], [380, 'IMBAQUINGO BRENDA', 4],
  [48, 'SAMUEZA BELEN', 3], [40, 'PRADO IRMA ', 3], [104, 'SARAGURO JHEYMY', 2], [340, 'MIREYA VILANEZ', 2], [372, 'VELASTEGUI ESTEFANIA', 1]
];

const contactosReales = (): FilaContacto[] => {
  const bases: string[] = [];
  for (const [b, , , disp] of BASES.filter((x) => ELEGIDAS.includes(x[0]))) for (let i = 0; i < disp; i++) bases.push(b);
  const filas: FilaContacto[] = [];
  let k = 0;
  for (const [id, , n] of ASESORES) {
    for (let i = 0; i < n; i++, k++) {
      filas.push({
        id_lista: 1000 + k, telefono: `09${String(10000000 + k)}`, asignado: id, estado: k % 3 === 0 ? 3 : 2, identificadorOriginal: bases[k],
        fecha_alta: '2026-11-10 10:00:00', estado_descripcion: k % 3 === 0 ? 'Apagado' : 'No Contesta'
      });
    }
  }
  return filas;
};

interface Opciones { cupos?: number; registros?: number; faltantes?: number; guardiaCorta?: boolean; filas?: FilaContacto[] }
function crearDeps(op: Opciones = {}) {
  const escrituras: Array<{ sql: string; values: Array<string | number | null> }> = [];
  const lecturas: string[] = [];
  let transacciones = 0;
  const deps: BaseDeps = {
    consultar: async (sql) => {
      lecturas.push(sql);
      if (/FROM notas_registros_estados ORDER/.test(sql)) return { rows: CATALOGO, truncated: false };
      if (/FROM notas_registros_bancos/.test(sql)) return { rows: [{ id_banco: 2, banco: 'DINERS', prefijo: 'DIN' }], truncated: false };
      if (/GROUP BY R\.identificadorOriginal/.test(sql)) {
        return { rows: BASES.map(([base, ventas, contactos, disponibles, asesores]) => ({ base, ventas, contactos, disponibles, asesores })), truncated: false };
      }
      if (/FROM notas_registros R LEFT JOIN/.test(sql)) return { rows: op.filas ?? contactosReales(), truncated: false };
      if (/FROM usuarios WHERE id_usuario IN/.test(sql)) return { rows: ASESORES.map(([id_usuario, nombres]) => ({ id_usuario, nombres, tipo: 6, estado: 0 })), truncated: false };
      if (/NOT EXISTS/.test(sql)) return { rows: [{ n: op.faltantes ?? 39 }], truncated: false };
      if (/FROM notas_registros_cupos WHERE id_banco/.test(sql)) return { rows: [{ n: op.cupos ?? 0 }], truncated: false };
      if (/FROM notas_registros WHERE banco = \? AND identificador = \?/.test(sql)) return { rows: [{ n: op.registros ?? 0 }], truncated: false };
      throw new Error(`consulta no prevista: ${sql}`);
    },
    llamadas: async () => { throw new Error('no debe consultar Asterisk'); },
    transaccion: async (fn) => {
      transacciones++;
      return fn({
        ejecutar: async (sql, values = []) => {
          escrituras.push({ sql, values });
          if (sql === SQL_LOTE_INSERT) return { affectedRows: 1, insertId: 88 };
          if (sql.startsWith('INSERT INTO mcp_base_historial')) return { affectedRows: values.length - 3, insertId: 0 };
          if (sql === SQL_CUPOS_INSERT) return { affectedRows: 39, insertId: 0 };
          if (sql === SQL_CUPOS_INSERT_FALTANTES) return { affectedRows: op.faltantes ?? 39, insertId: 0 };
          return { affectedRows: values.length - 2, insertId: 0 };
        },
        consultar: async (sql, values = []) => {
          if (/AND identificadorOriginal IN/.test(sql)) {
            const nIds = (sql.match(/id_lista IN \(([?,]+)\)/)![1].length + 1) / 2;
            return [{ n: op.guardiaCorta ? nIds - 1 : nIds }];
          }
          if (/NOT EXISTS/.test(sql)) return [{ n: op.faltantes ?? 39 }];
          if (/FROM usuarios/.test(sql)) return [{ n: 39 }];
          return [{ n: op.cupos ?? 0 }];
        }
      });
    },
    usuarioMcp: async () => 'cmino',
    ahora: () => NOW,
    secreto: () => SECRETO,
    log: () => undefined
  };
  return { deps, escrituras, lecturas, transacciones: () => transacciones };
}

const payload = (r: { content: Array<{ text: string }> }) => JSON.parse(/```json\n([\s\S]*)\n```/.exec(r.content[0].text)![1]);
const RANGO = { fecha_desde: '2026-11-01', fecha_hasta: '2026-11-30' };
const RESUMEN = { vista: 'resumen' as const, ...RANGO, bases: ELEGIDAS, asesores: ASESORES.map((a) => a[0]), destino: 'nuevo' as const };

test('vista bases: 23 bases y 147 ventas reales de noviembre; tasa, % del total y disponibles', async () => {
  const { deps } = crearDeps();
  const r = await handleBuscarBasePorVentas({ vista: 'bases', ...RANGO }, '1', deps);
  const p = payload(r);
  assert.equal(p.total_ventas, 147);
  assert.equal(p.bases_con_ventas, 23);
  assert.equal(p.ranking.length, 23);
  assert.deepEqual(p.ranking[0], {
    n: 1, base: '2026-11-17 VIS-1244', ventas: 26, pct_del_total_de_ventas: 17.69, contactos_totales: 1099, tasa_venta_pct: 2.37, disponibles: 26, asesores_con_disponibles: 10
  });
  assert.deepEqual(p.estados_para_disponibles, ['2 No Contesta', '3 Apagado']);
  assert.match(p.criterio_ventas, /estado 7/);
});

test('vista bases: orden por tasa, mínimo de ventas y límite', async () => {
  const { deps } = crearDeps();
  const porTasa = payload(await handleBuscarBasePorVentas({ vista: 'bases', ...RANGO, orden: 'tasa', limite: 3 }, '1', deps));
  assert.deepEqual(porTasa.ranking.map((x: any) => x.base), ['2026-11-09 DIN-500', '2026-11-05 MASTER-939', '2026-11-17 VIS-1244']);
  const min = payload(await handleBuscarBasePorVentas({ vista: 'bases', ...RANGO, minimo_ventas: 10 }, '1', deps));
  assert.deepEqual(min.ranking.map((x: any) => x.ventas), [26, 20, 16, 13, 11, 10]);
  const disp = payload(await handleBuscarBasePorVentas({ vista: 'bases', ...RANGO, orden: 'disponibles', limite: 1 }, '1', deps));
  assert.equal(disp.ranking[0].base, '2026-11-05 VIS-2623');
});

test('las consultas son de solo lectura, con banco 2, teléfono de 10 dígitos y estado 7 fijo para las ventas', () => {
  const b = buildBasesQuery({ banco: 2, desde: '2026-11-01', hastaExclusivo: '2026-12-01', estados: [2, 3] });
  assert.doesNotThrow(() => validateReadOnlySql(b.sql));
  assert.match(b.sql, /SUM\(R\.estado = 7\)/);
  assert.match(b.sql, /LENGTH\(R\.telefono\) = 10/);
  assert.deepEqual(b.values, [2, 3, 2, 3, 2, '2026-11-01 00:00:00', '2026-12-01 00:00:00']);
  const c = buildContactosQuery({ banco: 2, desde: '2026-11-01', hastaExclusivo: '2026-12-01', estados: [2, 3], bases: ['a', 'b'] });
  assert.doesNotThrow(() => validateReadOnlySql(c.sql));
  assert.match(c.sql, /R\.estado IN \(\?,\?\)/);
  assert.match(c.sql, /R\.identificadorOriginal IN \(\?,\?\)/);
  assert.doesNotThrow(() => validateReadOnlySql(SQL_CUPOS_FALTANTES_CONTAR));
});

test('estados prohibidos (7, 10, 26, 27, 30, 35), por id o por nombre, se rechazan; por defecto 2 y 3', () => {
  assert.deepEqual(resolverEstadosVentas(undefined, CATALOGO), [2, 3]);
  assert.deepEqual(resolverEstadosVentas(['no interesado', 'Interesado', 2], CATALOGO), [2, 4, 5]);
  for (const e of [7, 10, 26, 27, 30, 35, 'Venta Realizada', 'bloqueado', 'Ventas Sin Cupo', 'Venta Anterior']) {
    assert.throws(() => resolverEstadosVentas([2, e], CATALOGO), /prohibido/, String(e));
  }
  assert.deepEqual(ESTADOS_PROHIBIDOS_VENTAS, [7, 10, 26, 27, 30, 35]);
});

test('vista asesores: 197 contactos únicos de las 7 bases y los 25 asesores del script 4', async () => {
  const { deps } = crearDeps();
  const p = payload(await handleBuscarBasePorVentas({ vista: 'asesores', ...RANGO, bases: ELEGIDAS }, '1', deps));
  assert.equal(p.contactos_unicos, 197);
  assert.equal(p.ranking_asesores.length, 25);
  assert.deepEqual(p.ranking_asesores[0], { n: 1, id: 64, asesor: 'ZHINDON CARMEN', contactos: 20 });
  assert.equal(p.ranking_asesores.reduce((s: number, a: any) => s + a.contactos, 0), 197);
  assert.equal(p.ranking_asesores[24].contactos, 1);
});

test('una base que no está entre las que tienen ventas se rechaza (evita errores de tipeo)', async () => {
  const { deps } = crearDeps();
  const r = await handleBuscarBasePorVentas({ vista: 'asesores', ...RANGO, bases: ['2026-11-17 VIS-1245'] }, '1', deps);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /No están entre las bases con ventas/);
  const sin = await handleBuscarBasePorVentas({ vista: 'asesores', ...RANGO }, '1', deps);
  assert.match(sin.content[0].text, /Indique las bases elegidas/);
});

test('sin rango de fechas pide el rango', async () => {
  const { deps } = crearDeps();
  const r = await handleBuscarBasePorVentas({ vista: 'bases' }, '1', deps);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /rango de fechas/);
});

test('resumen sin destino: bloquea, pregunta el destino y no da código', async () => {
  const { deps } = crearDeps();
  const p = payload(await handleBuscarBasePorVentas({ ...RESUMEN, destino: undefined }, '1', deps));
  assert.equal(p.puede_aplicarse, false);
  assert.equal(p.codigo_confirmacion, undefined);
  assert.match(p.bloqueos[0], /Falta el destino/);
});

test('resumen con destino nuevo: 197 a reasignar, identificador AAAA-MM-DD DIN-197 y 39 cupos por crear', async () => {
  const { deps } = crearDeps();
  const p = payload(await handleBuscarBasePorVentas(RESUMEN, '1', deps));
  assert.equal(p.puede_aplicarse, true);
  assert.equal(p.total_a_reasignar, 197);
  assert.equal(p.identificador, '2026-12-16 DIN-197');
  assert.equal(p.efecto_al_confirmar.cupos_que_se_crean_en_0, 39);
  assert.match(p.codigo_confirmacion, /^\d+\.[0-9a-f]{32}$/);
  assert.equal(p.desglose_a_liberar.por_base.reduce((s: number, x: any) => s + x.cantidad, 0), 197);
  assert.equal(p.asesores_elegidos.length, 25);
});

test('resumen con un subconjunto de asesores (por nombre y por id) cuenta solo sus contactos', async () => {
  const { deps } = crearDeps();
  const p = payload(await handleBuscarBasePorVentas({ ...RESUMEN, asesores: ['zhindon carmen', 147, 'Cordova'], nombre_identificador: '2026-12-16 DIN-ventas' }, '1', deps));
  assert.equal(p.total_a_reasignar, 20 + 16 + 15);
  assert.equal(p.identificador, '2026-12-16 DIN-ventas');
  const amb = await handleBuscarBasePorVentas({ ...RESUMEN, asesores: ['martinez'] }, '1', deps);
  assert.match(amb.content[0].text, /ambiguo/);
  const desconocido = await handleBuscarBasePorVentas({ ...RESUMEN, asesores: [999] }, '1', deps);
  assert.match(desconocido.content[0].text, /no está en el ranking/);
});

test('destino nuevo: bloquea si ya hay cupos con ese nombre; existente: exige que exista y solo crea los cupos faltantes', async () => {
  const dup = payload(await handleBuscarBasePorVentas({ ...RESUMEN, nombre_identificador: 'X' }, '1', crearDeps({ cupos: 5 }).deps));
  assert.equal(dup.puede_aplicarse, false);
  assert.match(dup.bloqueos[0], /Ya existen 5 cupos/);

  const noExiste = payload(await handleBuscarBasePorVentas({ ...RESUMEN, destino: 'existente', identificador_existente: '2026-12-03 DIN-1000' }, '1', crearDeps().deps));
  assert.match(noExiste.bloqueos[0], /no existe en el banco 2/);

  const ok = payload(await handleBuscarBasePorVentas(
    { ...RESUMEN, destino: 'existente', identificador_existente: '2026-12-03 DIN-1000' }, '1', crearDeps({ cupos: 40, registros: 0, faltantes: 3 }).deps
  ));
  assert.equal(ok.puede_aplicarse, true);
  assert.equal(ok.identificador, '2026-12-03 DIN-1000');
  assert.equal(ok.efecto_al_confirmar.cupos_que_se_crean_en_0, 3);

  const sinNombre = payload(await handleBuscarBasePorVentas({ ...RESUMEN, destino: 'existente' }, '1', crearDeps().deps));
  assert.match(sinNombre.bloqueos[0], /identificador_existente/);
});

test('aplicar con el código correcto: guarda, historial, libera y crea cupos en una transacción', async () => {
  const { deps, escrituras, transacciones } = crearDeps();
  const prev = payload(await handleBuscarBasePorVentas(RESUMEN, '1', deps));
  const r = await handleAplicarBasePorVentas({ ...RESUMEN, codigo_confirmacion: prev.codigo_confirmacion }, '1', deps);
  const p = payload(r);
  assert.equal(p.aplicado, true);
  assert.equal(p.registros_liberados, 197);
  assert.equal(p.id_lote, 88);
  assert.equal(p.cupos_creados, 39);
  assert.equal(transacciones(), 1);
  const lote = escrituras.find((e) => e.sql === SQL_LOTE_INSERT)!;
  assert.deepEqual(lote.values.slice(2, 4), ['cmino', 'liberar']);
  assert.equal(lote.values[6], 197);
  assert.equal(JSON.parse(String(lote.values[9])).origen, 'por_ventas');
  assert.ok(escrituras.some((e) => e.sql.startsWith('INSERT INTO mcp_base_historial')));
  const lib = escrituras.find((e) => e.sql.startsWith('UPDATE notas_registros SET asignadoAnterior'))!;
  assert.match(lib.sql, /asignado=0, estado=0, observaciones=''/);
  assert.equal(lib.values[0], '2026-12-16 DIN-197');
  assert.ok(escrituras.some((e) => e.sql === SQL_CUPOS_INSERT));
  assert.equal(escrituras.some((e) => /predictivo=1/i.test(e.sql)), false);
});

test('aplicar a un identificador existente crea solo los cupos que faltan (NOT EXISTS)', async () => {
  const op = { cupos: 40, faltantes: 3 };
  const { deps, escrituras } = crearDeps(op);
  const params = { ...RESUMEN, destino: 'existente' as const, identificador_existente: '2026-12-03 DIN-1000' };
  const prev = payload(await handleBuscarBasePorVentas(params, '1', deps));
  const p = payload(await handleAplicarBasePorVentas({ ...params, codigo_confirmacion: prev.codigo_confirmacion }, '1', deps));
  assert.equal(p.aplicado, true);
  assert.equal(p.cupos_creados, 3);
  assert.equal(p.identificador, '2026-12-03 DIN-1000');
  const ins = escrituras.find((e) => e.sql === SQL_CUPOS_INSERT_FALTANTES)!;
  assert.deepEqual(ins.values, [2, '2026-12-03 DIN-1000', 2, '2026-12-03 DIN-1000']);
  assert.equal(escrituras.some((e) => e.sql === SQL_CUPOS_INSERT), false);
});

test('aplicar con código inválido, vencido o de otros parámetros no escribe nada', async () => {
  const { deps, escrituras, transacciones } = crearDeps();
  const prev = payload(await handleBuscarBasePorVentas(RESUMEN, '1', deps));
  const malo = await handleAplicarBasePorVentas({ ...RESUMEN, codigo_confirmacion: prev.codigo_confirmacion.replace(/.$/, '0') }, '1', deps);
  assert.equal(payload(malo).aplicado, false);
  const otros = await handleAplicarBasePorVentas({ ...RESUMEN, asesores: [64], codigo_confirmacion: prev.codigo_confirmacion }, '1', deps);
  assert.equal(payload(otros).aplicado, false);
  const otroUsuario = await handleAplicarBasePorVentas({ ...RESUMEN, codigo_confirmacion: prev.codigo_confirmacion }, '2', deps);
  assert.equal(payload(otroUsuario).aplicado, false);
  const tarde = { ...deps, ahora: () => new Date(NOW.getTime() + 31 * 60 * 1000) };
  assert.equal(payload(await handleAplicarBasePorVentas({ ...RESUMEN, codigo_confirmacion: prev.codigo_confirmacion }, '1', tarde)).aplicado, false);
  assert.equal(escrituras.length, 0);
  assert.equal(transacciones(), 0);
});

test('aplicar sin destino o sin bloqueos resueltos no escribe', async () => {
  const { deps, escrituras } = crearDeps();
  const r = await handleAplicarBasePorVentas({ ...RESUMEN, destino: undefined, codigo_confirmacion: 'x'.repeat(20) }, '1', deps);
  assert.equal(payload(r).aplicado, false);
  assert.equal(escrituras.length, 0);
});

test('la guarda dentro de la transacción revierte si algún contacto ya no cumple (p. ej. pasó a venta)', async () => {
  const { deps } = crearDeps({ guardiaCorta: true });
  const prev = payload(await handleBuscarBasePorVentas(RESUMEN, '1', deps));
  const r = await handleAplicarBasePorVentas({ ...RESUMEN, codigo_confirmacion: prev.codigo_confirmacion }, '1', deps);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /siguen cumpliendo los criterios/);
  assert.match(sqlGuardia(2, 1, 2, 1), /estado IN \(\?,\?\) AND identificadorOriginal IN \(\?\) AND COALESCE\(asignado, 0\) IN \(\?\)/);
});

test('un teléfono repetido se libera una sola vez (queda la fila de fecha_alta más reciente)', async () => {
  const base = { asignado: 1, estado: 2, identificadorOriginal: 'B', estado_descripcion: 'No Contesta' };
  const r = quitarTelefonosRepetidos([
    { ...base, id_lista: 1, telefono: '0991111111', fecha_alta: '2026-11-01 08:00:00' },
    { ...base, id_lista: 2, telefono: '0991111111', fecha_alta: '2026-11-09 08:00:00' },
    { ...base, id_lista: 3, telefono: '0992222222', fecha_alta: '2026-11-02 08:00:00' },
    { ...base, id_lista: 4, telefono: '0992222222', fecha_alta: '2026-11-02 08:00:00' }
  ]);
  assert.deepEqual(r.filas.map((f) => f.id_lista), [2, 4]);
  assert.equal(r.repetidas, 2);
  const { deps } = crearDeps({
    filas: [
      { ...base, id_lista: 1, telefono: '0991111111', asignado: 64, fecha_alta: '2026-11-01 08:00:00' },
      { ...base, id_lista: 2, telefono: '0991111111', asignado: 64, fecha_alta: '2026-11-09 08:00:00' }
    ]
  });
  const p = payload(await handleBuscarBasePorVentas({ ...RESUMEN, asesores: [64] }, '1', deps));
  assert.equal(p.total_a_reasignar, 1);
  assert.match(p.advertencias.join(' '), /teléfono repetido/);
});

test('asesores inactivos, sin usuario o sin asesor se rotulan; resolverAsesores exige elegir sin ambigüedad', () => {
  const ranking = [
    { id: 0, nombre: 'SIN ASESOR (asignado = 0)', cantidad: 3 },
    { id: 5, nombre: 'PEREZ ANA (asesor INACTIVO)', cantidad: 2 },
    { id: 6, nombre: 'PEREZ LUIS', cantidad: 1 }
  ];
  assert.deepEqual(resolverAsesores([0, 'luis'], ranking).map((a) => a.id), [0, 6]);
  assert.throws(() => resolverAsesores(['perez'], ranking), /ambiguo/);
  assert.throws(() => resolverAsesores(['nadie'], ranking), /no está en el ranking/);
});

test('esquemas Zod: vista obligatoria y código obligatorio para aplicar', () => {
  assert.equal(BuscarBasePorVentasInputSchema.safeParse({ ...RANGO }).success, false);
  assert.equal(BuscarBasePorVentasInputSchema.safeParse({ vista: 'bases', ...RANGO, orden: 'tasa', limite: 10 }).success, true);
  assert.equal(BuscarBasePorVentasInputSchema.safeParse({ vista: 'otra' }).success, false);
  assert.equal(AplicarBasePorVentasInputSchema.safeParse({ ...RANGO, bases: ['a'], asesores: [1], destino: 'nuevo' }).success, false);
  assert.equal(AplicarBasePorVentasInputSchema.safeParse({ ...RANGO, bases: ['a'], asesores: [1], destino: 'nuevo', codigo_confirmacion: 'x'.repeat(20) }).success, true);
  assert.equal(BuscarBasePorVentasInputSchema.safeParse({ vista: 'resumen', destino: 'otro' }).success, false);
});
