/**
 * KARDEX diario — almacenamiento en Netlify Blobs.
 *
 * Guarda hasta MAX_DIAS fotos de stock (una por fecha) fuera del repositorio:
 * el código sigue siendo público, pero las cantidades, códigos y pallets no
 * se publican en GitHub ni engordan el historial de Git.
 *
 * Rutas (todas sobre /.netlify/functions/kardex):
 *   GET    ?indice=1          → resumen de los días guardados (rápido)
 *   GET    ?fecha=YYYY-MM-DD  → un día completo
 *   GET    ?todo=1            → los días completos que quepan en la respuesta
 *                               (el límite de Netlify son 6 MB por llamada;
 *                                los que no caben se listan en 'faltan')
 *   PUT                       → guarda o reemplaza un día y rota a MAX_DIAS
 *   DELETE ?fecha=YYYY-MM-DD  → borra un día
 *
 * Acceso: cabecera 'x-kardex-clave' igual a la variable de entorno
 * KARDEX_CLAVE del sitio en Netlify. Sin esa variable la función no guarda
 * nada y responde 503, para no dejar el panel abierto a cualquiera.
 */

const MAX_DIAS = 10;
// Lambda corta las respuestas por encima de 6 MB; se deja margen de sobra
const TOPE_RESPUESTA = 4.5 * 1024 * 1024;
const STORE = 'kardex';
const KEY_INDICE = 'indice';
const keyDia = fecha => 'dia/' + fecha;

function json(body, status) {
    return new Response(JSON.stringify(body), {
        status: status || 200,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store'
        }
    });
}

async function abrirStore() {
    const { getStore } = await import('@netlify/blobs');
    return getStore({ name: STORE, consistency: 'strong' });
}

function esFecha(valor) {
    return typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(valor);
}

/** El día que llega del panel, limpio y con lo mínimo necesario */
function sanearDia(cuerpo) {
    if (!cuerpo || !esFecha(cuerpo.fecha)) return null;
    if (!Array.isArray(cuerpo.u)) return null;

    const unidades = [];
    for (let i = 0; i < cuerpo.u.length; i++) {
        const f = cuerpo.u[i];
        if (!Array.isArray(f) || f.length < 3) continue;
        unidades.push([
            String(f[0] === undefined || f[0] === null ? '' : f[0]),
            String(f[1] === undefined || f[1] === null ? '' : f[1]),
            String(f[2] === undefined || f[2] === null ? '' : f[2]),
            Number(f[3]) || 0,
            Number(f[4]) || 0,
            Number(f[5]) || 0
        ]);
    }
    if (unidades.length === 0) return null;

    const nombres = {};
    if (cuerpo.nombres && typeof cuerpo.nombres === 'object') {
        Object.keys(cuerpo.nombres).slice(0, 20000).forEach(codigo => {
            nombres[String(codigo)] = String(cuerpo.nombres[codigo] || '').slice(0, 120);
        });
    }

    return {
        fecha: cuerpo.fecha,
        guardado: new Date().toISOString(),
        filas: Number(cuerpo.filas) || unidades.length,
        idioma: cuerpo.idioma === 'en' ? 'en' : 'es',
        // Un día parcial trae solo las filas en negativo (el reporte de negativos)
        parcial: cuerpo.parcial === true,
        nota: String(cuerpo.nota || '').slice(0, 300),
        resumen: cuerpo.resumen && typeof cuerpo.resumen === 'object' ? cuerpo.resumen : {},
        nombres: nombres,
        u: unidades
    };
}

function resumirDia(dia) {
    return {
        fecha: dia.fecha,
        guardado: dia.guardado,
        filas: dia.filas,
        unidades: dia.u.length,
        parcial: dia.parcial,
        idioma: dia.idioma,
        nota: dia.nota,
        resumen: dia.resumen
    };
}

async function leerIndice(store) {
    const indice = await store.get(KEY_INDICE, { type: 'json' });
    return Array.isArray(indice) ? indice : [];
}

/** Más reciente primero */
function ordenar(indice) {
    return indice.slice().sort((a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : 0));
}

export default async (req) => {
    const clave = process.env.KARDEX_CLAVE;
    if (!clave) {
        return json({
            error: 'sin-configurar',
            mensaje: 'Falta la variable de entorno KARDEX_CLAVE en el sitio de Netlify.'
        }, 503);
    }
    if (req.headers.get('x-kardex-clave') !== clave) {
        return json({ error: 'clave', mensaje: 'Clave de administrador incorrecta.' }, 401);
    }

    let store;
    try {
        store = await abrirStore();
    } catch (error) {
        return json({ error: 'almacen', mensaje: String(error && error.message || error) }, 500);
    }

    const url = new URL(req.url);

    try {
        if (req.method === 'GET') {
            const fecha = url.searchParams.get('fecha');
            if (fecha) {
                if (!esFecha(fecha)) return json({ error: 'fecha' }, 400);
                const dia = await store.get(keyDia(fecha), { type: 'json' });
                if (!dia) return json({ error: 'no-existe' }, 404);
                return json({ dia: dia });
            }

            const indice = ordenar(await leerIndice(store));

            if (url.searchParams.get('todo') === '1') {
                // Una función de Netlify no puede devolver más de 6 MB, así que
                // se van sumando días hasta acercarse al límite y el resto se
                // deja para pedirlos de uno en uno con ?fecha=
                const dias = [];
                const faltan = [];
                let tamano = 0;

                for (let i = 0; i < indice.length; i++) {
                    const fecha = indice[i].fecha;
                    if (tamano >= TOPE_RESPUESTA) { faltan.push(fecha); continue; }
                    const crudo = await store.get(keyDia(fecha), { type: 'text' });
                    if (!crudo) continue;
                    if (tamano + crudo.length > TOPE_RESPUESTA && dias.length > 0) {
                        faltan.push(fecha);
                        continue;
                    }
                    tamano += crudo.length;
                    try { dias.push(JSON.parse(crudo)); } catch (e) { faltan.push(fecha); }
                }

                return json({ dias: dias, faltan: faltan, truncado: faltan.length > 0, max: MAX_DIAS });
            }

            return json({ indice: indice, max: MAX_DIAS });
        }

        if (req.method === 'PUT' || req.method === 'POST') {
            let cuerpo;
            try {
                cuerpo = await req.json();
            } catch (e) {
                return json({ error: 'cuerpo' }, 400);
            }

            const dia = sanearDia(cuerpo);
            if (!dia) return json({ error: 'datos', mensaje: 'Faltan la fecha o las filas.' }, 400);

            const indice = await leerIndice(store);
            const existia = indice.some(d => d.fecha === dia.fecha);
            if (existia && cuerpo.reemplazar !== true) {
                const previo = indice.find(d => d.fecha === dia.fecha);
                return json({ error: 'duplicado', dia: previo }, 409);
            }

            await store.setJSON(keyDia(dia.fecha), dia);

            let nuevo = ordenar(indice.filter(d => d.fecha !== dia.fecha).concat([resumirDia(dia)]));
            const sobran = nuevo.slice(MAX_DIAS);
            nuevo = nuevo.slice(0, MAX_DIAS);

            for (let i = 0; i < sobran.length; i++) {
                try { await store.delete(keyDia(sobran[i].fecha)); } catch (e) { /* ya no estaba */ }
            }
            await store.setJSON(KEY_INDICE, nuevo);

            return json({
                guardado: resumirDia(dia),
                reemplazado: existia,
                eliminados: sobran.map(d => d.fecha),
                indice: nuevo,
                max: MAX_DIAS
            });
        }

        if (req.method === 'DELETE') {
            const fecha = url.searchParams.get('fecha');
            if (!esFecha(fecha)) return json({ error: 'fecha' }, 400);
            try { await store.delete(keyDia(fecha)); } catch (e) { /* ya no estaba */ }
            const nuevo = ordenar(await leerIndice(store)).filter(d => d.fecha !== fecha);
            await store.setJSON(KEY_INDICE, nuevo);
            return json({ eliminado: fecha, indice: nuevo, max: MAX_DIAS });
        }

        return json({ error: 'metodo' }, 405);
    } catch (error) {
        return json({ error: 'servidor', mensaje: String(error && error.message || error) }, 500);
    }
};
