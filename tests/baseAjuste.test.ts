import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BaseDeps, FilaBase, SQL_CUPOS_INSERT, SQL_LOTE_INSERT, evaluarLlamadas, evaluarSinLlamadas, handleAplicarBase, handleBuscarBase
} from '../src/mcp/tools/baseTool';
import { SQL_ASESORES_TIPO6 } from '../src/mcp/tools/baseComun';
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

function crearDeps(filas: FilaBase[] = FILAS, llamadas: LlamadasPorTelefono = new Map()) {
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
      if (/FROM usuarios WHERE tipo = 6 AND estado = 0/.test(sql)) return { rows: [{ n: 39 }], truncated: false };
      if (/FROM notas_registros_cupos WHERE id_banco/.test(sql)) return { rows: [{ n: 0 }], truncated: false };
      if (/FROM notas_registros WHERE banco/.test(sql)) return { rows: [{ n: 0 }], truncated: false };
      throw new Error(`consulta no prevista: ${sql}`);
    },
    llamadas: async () => { asterisk++; return llamadas; },
    transaccion: async (fn) => fn({
      ejecutar: async (sql, values = []) => {
        escrituras.push({ sql, values });
        if (sql === SQL_LOTE_INSERT) return { affectedRows: 1, insertId: 55 };
        if (sql.startsWith('INSERT INTO mcp_base_historial')) return { affectedRows: values.length - 3, insertId: 0 };
        if (sql === SQL_CUPOS_INSERT) return { affectedRows: 39, insertId: 0 };
        return { affectedRows: values.length - 2, insertId: 0 };
      },
      consultar: async () => [{ n: 0 }]
    }),
    usuarioMcp: async () => 'cmino',
    ahora: () => NOW,
    secreto: () => SECRETO,
    log: () => undefined
  };
  return { deps, consultas, escrituras, asterisk: () => asterisk };
}
const payload = (r: { content: Array<{ text: string }> }) => JSON.parse(/```json\n([\s\S]*)\n```/.exec(r.content[0].text)![1]);
const P = { fecha_desde: '2026-12-01', fecha_hasta: '2026-12-15' };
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
