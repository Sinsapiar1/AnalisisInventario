/**
 * Almacenamiento del KARDEX diario.
 *
 * Dónde viven los datos:
 *   - En Netlify Blobs, a través de /.netlify/functions/kardex, para que los
 *     10 días estén disponibles desde cualquier equipo y NO queden en el
 *     repositorio público ni en el historial de Git.
 *   - Copia local en IndexedDB, para abrir el panel al instante y poder
 *     consultarlo aunque el sitio esté sin conexión.
 *
 * La clave de administrador (variable KARDEX_CLAVE en Netlify) se guarda en
 * este navegador y viaja en la cabecera 'x-kardex-clave'. Si no hay clave o la
 * función no responde, el panel sigue funcionando solo con la copia local.
 */
(function(InventorySystem) {
    'use strict';

    InventorySystem.KardexStore = (function() {
        const MAX_DIAS = 10;
        const ENDPOINT = '/.netlify/functions/kardex';
        const CLAVE_KEY = 'kardex-clave';

        const DB_NAME = 'analisis-inventario';
        const STORE_NAME = 'estado';
        const DB_KEY = 'kardex';

        /* ---------- Clave de administrador ---------- */

        function getClave() {
            try { return localStorage.getItem(CLAVE_KEY) || ''; } catch (e) { return ''; }
        }

        function setClave(valor) {
            try {
                if (valor) localStorage.setItem(CLAVE_KEY, valor);
                else localStorage.removeItem(CLAVE_KEY);
            } catch (e) { /* sin acceso a localStorage */ }
        }

        function tieneClave() {
            return getClave() !== '';
        }

        /* ---------- Copia local (IndexedDB) ---------- */

        function abrirDB() {
            return new Promise((resolve, reject) => {
                if (!window.indexedDB) { reject(new Error('IndexedDB no disponible')); return; }
                const peticion = indexedDB.open(DB_NAME, 1);
                peticion.onupgradeneeded = () => {
                    if (!peticion.result.objectStoreNames.contains(STORE_NAME)) {
                        peticion.result.createObjectStore(STORE_NAME);
                    }
                };
                peticion.onsuccess = () => resolve(peticion.result);
                peticion.onerror = () => reject(peticion.error);
            });
        }

        function leerLocal() {
            return abrirDB().then(db => new Promise(resolve => {
                const tx = db.transaction(STORE_NAME, 'readonly');
                const peticion = tx.objectStore(STORE_NAME).get(DB_KEY);
                peticion.onsuccess = () => {
                    db.close();
                    const guardado = peticion.result;
                    resolve(guardado && Array.isArray(guardado.dias) ? guardado.dias : []);
                };
                peticion.onerror = () => { db.close(); resolve([]); };
            })).catch(() => []);
        }

        function escribirLocal(dias) {
            return abrirDB().then(db => new Promise(resolve => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).put({ dias: dias, sincronizado: new Date().toISOString() }, DB_KEY);
                tx.oncomplete = () => { db.close(); resolve(true); };
                tx.onerror = () => { db.close(); resolve(false); };
            })).catch(() => false);
        }

        /* ---------- Función de Netlify ---------- */

        function pedir(ruta, opciones) {
            const config = Object.assign({ headers: {} }, opciones || {});
            config.headers = Object.assign({ 'x-kardex-clave': getClave() }, config.headers);
            return fetch(ENDPOINT + (ruta || ''), config).then(respuesta =>
                respuesta.text().then(texto => {
                    let cuerpo = {};
                    try { cuerpo = texto ? JSON.parse(texto) : {}; } catch (e) { cuerpo = { error: 'respuesta' }; }
                    if (!respuesta.ok) {
                        const fallo = new Error(cuerpo.mensaje || cuerpo.error || ('HTTP ' + respuesta.status));
                        fallo.codigo = cuerpo.error || ('http-' + respuesta.status);
                        fallo.estado = respuesta.status;
                        fallo.datos = cuerpo;
                        throw fallo;
                    }
                    return cuerpo;
                })
            );
        }

        /**
         * Comprobar una clave contra la función (sin guardarla todavía)
         * @returns {Promise<Object>} - { ok, codigo, mensaje }
         */
        function probarClave(clave) {
            return fetch(ENDPOINT + '?indice=1', { headers: { 'x-kardex-clave': clave } })
                .then(respuesta => respuesta.text().then(texto => {
                    let cuerpo = {};
                    try { cuerpo = texto ? JSON.parse(texto) : {}; } catch (e) { /* sin cuerpo */ }
                    return {
                        ok: respuesta.ok,
                        estado: respuesta.status,
                        codigo: cuerpo.error || '',
                        mensaje: cuerpo.mensaje || ''
                    };
                }))
                .catch(error => ({ ok: false, estado: 0, codigo: 'red', mensaje: String(error.message || error) }));
        }

        /* ---------- Operaciones del panel ---------- */

        function ordenar(dias) {
            return dias.slice().sort((a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : 0));
        }

        /**
         * Descargar varios días, de cuatro en cuatro.
         * Se piden de uno en uno a propósito: una función de Netlify no puede
         * devolver más de 6 MB por llamada, y con 15.000 filas diarias los diez
         * días juntos pasan de ese límite.
         */
        function descargarDias(fechas, alAvanzar) {
            const pendientes = fechas.slice();
            const obtenidos = [];
            const total = pendientes.length;
            let hechos = 0;

            function siguiente() {
                if (pendientes.length === 0) return Promise.resolve();
                const fecha = pendientes.shift();
                return pedir('?fecha=' + encodeURIComponent(fecha))
                    .then(cuerpo => { if (cuerpo.dia) obtenidos.push(cuerpo.dia); })
                    .catch(() => { /* ese día se queda fuera, los demás siguen */ })
                    .then(() => {
                        hechos++;
                        if (alAvanzar) alAvanzar(hechos, total);
                        return siguiente();
                    });
            }

            const hilos = [];
            for (let i = 0; i < Math.min(4, total); i++) hilos.push(siguiente());
            return Promise.all(hilos).then(() => obtenidos);
        }

        /**
         * Cargar los días guardados.
         *
         * Primero el índice (ligero) y después solo los días que falten en la
         * copia local o que hayan cambiado en el servidor; lo ya descargado se
         * reutiliza, así que abrir el panel otro día solo baja el día nuevo.
         *
         * @param {Function} [alAvanzar] - Progreso de la descarga (hechos, total)
         * @returns {Promise<Object>} - { dias, origen, aviso, descargados }
         */
        function cargar(alAvanzar) {
            if (!tieneClave()) {
                return leerLocal().then(dias => ({ dias: ordenar(dias), origen: 'local', aviso: 'sin-clave' }));
            }

            return pedir('?indice=1')
                .then(cuerpo => {
                    const indice = ordenar(cuerpo.indice || []);
                    return leerLocal().then(locales => {
                        const porFecha = new Map();
                        locales.forEach(dia => porFecha.set(dia.fecha, dia));

                        const faltan = indice.filter(resumen => {
                            const local = porFecha.get(resumen.fecha);
                            return !local || local.guardado !== resumen.guardado || !local.u;
                        }).map(resumen => resumen.fecha);

                        return descargarDias(faltan, alAvanzar).then(nuevos => {
                            nuevos.forEach(dia => porFecha.set(dia.fecha, dia));

                            const enServidor = {};
                            indice.forEach(resumen => { enServidor[resumen.fecha] = true; });

                            const delServidor = indice
                                .map(resumen => porFecha.get(resumen.fecha))
                                .filter(dia => dia && dia.u);

                            // Días que solo existen en este navegador (se cargaron sin
                            // clave). No se pierden de vista: se marcan para poder subirlos.
                            const soloAqui = locales
                                .filter(dia => dia && dia.u && !enServidor[dia.fecha])
                                .map(dia => Object.assign({}, dia, { soloLocal: true }));

                            const dias = ordenar(delServidor.concat(soloAqui)).slice(0, MAX_DIAS);

                            return escribirLocal(dias).then(() => ({
                                dias: dias,
                                origen: 'nube',
                                aviso: delServidor.length < indice.length ? 'incompleto' : '',
                                descargados: nuevos.length,
                                soloLocal: soloAqui.length
                            }));
                        });
                    });
                })
                .catch(error => leerLocal().then(dias => ({
                    dias: ordenar(dias),
                    origen: 'local',
                    aviso: error.codigo || 'red',
                    mensaje: error.message
                })));
        }

        /**
         * Guardar (o reemplazar) un día.
         * @param {Object} dia - Foto del stock ya preparada
         * @param {boolean} reemplazar - true para sobrescribir una fecha existente
         * @returns {Promise<Object>} - { origen, reemplazado, eliminados, dias }
         */
        // Una función de Netlify no acepta más de 6 MB por llamada; con margen,
        // un día de más de 5 MB se queda en el navegador y se avisa.
        const TOPE_ENVIO = 5 * 1024 * 1024;

        function guardar(dia, reemplazar) {
            const cuerpo = Object.assign({}, dia, { reemplazar: !!reemplazar });

            function guardarLocal(resultadoNube) {
                return leerLocal().then(dias => {
                    const sinEsaFecha = dias.filter(d => d.fecha !== dia.fecha);
                    const todos = ordenar(sinEsaFecha.concat([dia]));
                    const vivos = todos.slice(0, MAX_DIAS);
                    const eliminados = todos.slice(MAX_DIAS).map(d => d.fecha);
                    return escribirLocal(vivos).then(() => ({
                        origen: resultadoNube ? 'nube' : 'local',
                        reemplazado: resultadoNube ? !!resultadoNube.reemplazado : sinEsaFecha.length !== dias.length,
                        eliminados: resultadoNube ? (resultadoNube.eliminados || []) : eliminados,
                        dias: vivos
                    }));
                });
            }

            if (!tieneClave()) {
                return guardarLocal(null).then(resultado => {
                    resultado.aviso = 'sin-clave';
                    return resultado;
                });
            }

            const tamano = JSON.stringify(cuerpo).length;
            if (tamano > TOPE_ENVIO) {
                return guardarLocal(null).then(resultado => {
                    resultado.aviso = 'demasiado-grande';
                    resultado.megas = Math.round(tamano / 1024 / 1024 * 10) / 10;
                    return resultado;
                });
            }

            return pedir('', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(cuerpo)
            }).then(respuesta => guardarLocal(respuesta))
              .catch(error => {
                  if (error.codigo === 'duplicado') throw error;
                  if (error.codigo === 'clave') throw error;
                  // Sin nube (función caída o sitio local): al menos no perder el día
                  return guardarLocal(null).then(resultado => {
                      resultado.aviso = error.codigo || 'red';
                      resultado.mensaje = error.message;
                      return resultado;
                  });
              });
        }

        /**
         * Subir al servidor los días que solo están en este navegador.
         * @returns {Promise<Object>} - { subidos, fallidos }
         */
        function subirPendientes(dias, alAvanzar) {
            const pendientes = (dias || []).filter(dia => dia.soloLocal);
            const total = pendientes.length;
            let hechos = 0;
            let subidos = 0;
            let fallidos = 0;

            if (!tieneClave() || total === 0) {
                return Promise.resolve({ subidos: 0, fallidos: 0, total: total });
            }

            function siguiente() {
                if (pendientes.length === 0) return Promise.resolve();
                const dia = pendientes.shift();
                const cuerpo = Object.assign({}, dia, { reemplazar: true });
                delete cuerpo.soloLocal;
                return pedir('', {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(cuerpo)
                })
                    .then(() => { subidos++; })
                    .catch(() => { fallidos++; })
                    .then(() => {
                        hechos++;
                        if (alAvanzar) alAvanzar(hechos, total);
                        return siguiente();
                    });
            }

            return siguiente().then(() => ({ subidos: subidos, fallidos: fallidos, total: total }));
        }

        /**
         * Borrar un día
         */
        function borrar(fecha) {
            function borrarLocal(origen) {
                return leerLocal()
                    .then(dias => escribirLocal(dias.filter(d => d.fecha !== fecha)).then(() => ({ origen: origen })));
            }
            if (!tieneClave()) return borrarLocal('local');
            return pedir('?fecha=' + encodeURIComponent(fecha), { method: 'DELETE' })
                .then(() => borrarLocal('nube'))
                .catch(error => borrarLocal('local').then(r => {
                    r.aviso = error.codigo || 'red';
                    return r;
                }));
        }

        return {
            MAX_DIAS,
            getClave,
            setClave,
            tieneClave,
            probarClave,
            cargar,
            descargarDias,
            subirPendientes,
            guardar,
            borrar,
            leerLocal
        };
    })();
})(window.InventorySystem || (window.InventorySystem = {}));
