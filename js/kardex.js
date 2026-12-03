/**
 * Panel de administrador — KARDEX diario de stock.
 *
 * Qué hace:
 *   - Recibe el stock pegado con Ctrl+V desde el Excel de Axapta (o el archivo
 *     ya cargado en la pantalla principal) y lo guarda como la foto de un día.
 *   - Mantiene hasta 10 días: al guardar el día 11 se elimina el más antiguo.
 *   - Si la fecha ya estaba guardada, pregunta antes de reemplazarla.
 *   - Compara día contra día cada unidad de stock (código + almacén + pallet,
 *     y también los códigos sin pallet) para ver movimientos y negativos.
 *
 * Los datos se guardan con InventorySystem.KardexStore (Netlify Blobs + copia
 * local). Aquí solo se preparan, se analizan y se dibujan.
 */
(function(InventorySystem) {
    'use strict';

    InventorySystem.Kardex = (function() {

        /* ===================== Constantes ===================== */

        const MAX_DIAS = 10;
        // Índices de cada unidad guardada: [código, almacén, pallet, físico, total disponible, en pedido]
        const U_COD = 0, U_ALM = 1, U_PAL = 2, U_FIS = 3, U_TOT = 4, U_PED = 5;
        const FILAS_POR_PAGINA = 50;

        const t = (clave, vars) => InventorySystem.I18n.t(clave, vars);
        const tn = (clave, n, vars) => InventorySystem.I18n.tn(clave, n, vars);
        const fmt = n => InventorySystem.Utils.formatNumber(n);

        /* ===================== Estado ===================== */

        let iniciado = false;
        let dias = [];            // más reciente primero, como lo devuelve el almacén
        let origen = 'local';     // 'nube' | 'local'
        let pendiente = null;     // día preparado y aún no guardado
        let graficos = {};
        let avisoClaveMostrado = false;
        let vista = {
            medida: 'fisico',     // 'fisico' | 'total'
            tipo: 'mov',          // todas | mov | neg | nuevoNeg | resuelto | conPallet | sinPallet
            almacen: '',
            busqueda: '',
            orden: 'movimiento',
            pagina: 1
        };

        /* ===================== Fechas y números ===================== */

        function hoyISO() {
            const d = new Date();
            const dos = n => String(n).padStart(2, '0');
            return d.getFullYear() + '-' + dos(d.getMonth() + 1) + '-' + dos(d.getDate());
        }

        function fechaDesdeISO(iso) {
            const partes = String(iso).split('-');
            return new Date(Number(partes[0]), Number(partes[1]) - 1, Number(partes[2]));
        }

        function fechaCorta(iso) {
            try {
                return new Intl.DateTimeFormat(InventorySystem.I18n.getLocale(), {
                    weekday: 'short', day: '2-digit', month: 'short'
                }).format(fechaDesdeISO(iso));
            } catch (e) { return iso; }
        }

        function fechaLarga(iso) {
            try {
                return new Intl.DateTimeFormat(InventorySystem.I18n.getLocale(), {
                    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
                }).format(fechaDesdeISO(iso));
            } catch (e) { return iso; }
        }

        function horaCorta(isoCompleto) {
            if (!isoCompleto) return '';
            try {
                return new Intl.DateTimeFormat(InventorySystem.I18n.getLocale(), {
                    hour: '2-digit', minute: '2-digit'
                }).format(new Date(isoCompleto));
            } catch (e) { return ''; }
        }

        function conSigno(n) {
            if (!n) return '0';
            return (n > 0 ? '+' : '−') + fmt(Math.abs(n));
        }

        /* ===================== Lectura del pegado ===================== */

        /**
         * Convertir el texto del portapapeles en filas de celdas.
         * Excel copia con tabuladores; también se admite ; o , por si llega un CSV.
         */
        function filasDesdeTexto(texto) {
            const lineas = String(texto || '').replace(/\r\n?/g, '\n').split('\n');
            const utiles = lineas.filter(linea => linea.trim() !== '');
            if (utiles.length === 0) return [];

            const separadores = ['\t', ';', ','];
            let mejor = { sep: '\t', columnas: 1 };
            separadores.forEach(sep => {
                const columnas = utiles[0].split(sep).length;
                if (columnas > mejor.columnas) mejor = { sep: sep, columnas: columnas };
            });

            return utiles.map(linea => linea.split(mejor.sep).map(celda => {
                const limpia = celda.trim().replace(/^"(.*)"$/, '$1');
                return limpia === '' ? null : limpia;
            }));
        }

        /**
         * Preparar la foto de un día a partir de las filas ya reconocidas.
         * Se agrupa por código + almacén + pallet: esa es la unidad que se
         * vigila (un pallet concreto, o el código sin pallet).
         */
        function prepararDia(items, fecha, idioma, nota) {
            const mapa = new Map();
            const nombres = {};
            const almacenes = new Set();
            const pallets = new Set();
            let sinPallet = 0;

            items.forEach(item => {
                const codigo = String(item.code);
                const almacen = String(item.warehouse || '');
                const pallet = String(item.palletId || '');
                const clave = codigo + '\u0001' + almacen + '\u0001' + pallet;

                if (!nombres[codigo] && item.name) nombres[codigo] = String(item.name).slice(0, 120);
                if (almacen) almacenes.add(almacen);
                if (pallet) pallets.add(pallet); else sinPallet++;

                let unidad = mapa.get(clave);
                if (!unidad) {
                    unidad = [codigo, almacen, pallet, 0, 0, 0];
                    mapa.set(clave, unidad);
                }
                unidad[U_FIS] += Number(item.physicalInventory) || 0;
                unidad[U_TOT] += Number(item.totalAvailable) || 0;
                unidad[U_PED] += Number(item.inOrder) || 0;
            });

            const unidades = Array.from(mapa.values());
            const resumen = {
                fisico: 0, totalDisp: 0, enPedido: 0,
                codigos: new Set(unidades.map(u => u[U_COD])).size,
                pallets: pallets.size,
                sinPallet: sinPallet,
                negFisico: 0, negTotal: 0,
                udsNegFisico: 0, udsNegTotal: 0,
                almacenes: Array.from(almacenes).sort()
            };
            unidades.forEach(u => {
                resumen.fisico += u[U_FIS];
                resumen.totalDisp += u[U_TOT];
                resumen.enPedido += u[U_PED];
                if (u[U_FIS] < 0) { resumen.negFisico++; resumen.udsNegFisico += u[U_FIS]; }
                if (u[U_TOT] < 0) { resumen.negTotal++; resumen.udsNegTotal += u[U_TOT]; }
            });

            return {
                fecha: fecha,
                guardado: new Date().toISOString(),
                filas: items.length,
                idioma: idioma || 'es',
                nota: nota || '',
                resumen: resumen,
                nombres: nombres,
                u: unidades
            };
        }

        /* ===================== Análisis día contra día ===================== */

        /** Días de más antiguo a más reciente, que es como se leen las columnas */
        function diasAsc() {
            return dias.slice().sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0));
        }

        function valorDe(unidad, medida) {
            return medida === 'total' ? unidad[U_TOT] : unidad[U_FIS];
        }

        /**
         * Matriz de unidades × días con sus variaciones.
         * Una unidad que desaparece del export se lee como 0 (el pallet se
         * consumió), pero en la tabla se muestra «—» para no confundirlo con
         * un cero informado.
         */
        function construirMatriz(medida) {
            const columnas = diasAsc();
            const total = columnas.length;
            const mapa = new Map();

            columnas.forEach((dia, indice) => {
                dia.u.forEach(unidad => {
                    const clave = unidad[U_COD] + '\u0001' + unidad[U_ALM] + '\u0001' + unidad[U_PAL];
                    let fila = mapa.get(clave);
                    if (!fila) {
                        fila = {
                            clave: clave,
                            codigo: unidad[U_COD],
                            nombre: '',
                            almacen: unidad[U_ALM],
                            pallet: unidad[U_PAL],
                            valores: new Array(total).fill(null),
                            pedido: new Array(total).fill(null)
                        };
                        mapa.set(clave, fila);
                    }
                    fila.valores[indice] = valorDe(unidad, medida);
                    fila.pedido[indice] = unidad[U_PED];
                    if (!fila.nombre && dia.nombres && dia.nombres[unidad[U_COD]]) {
                        fila.nombre = dia.nombres[unidad[U_COD]];
                    }
                });
            });

            const filas = Array.from(mapa.values());
            filas.forEach(fila => {
                const v = i => (fila.valores[i] === null ? 0 : fila.valores[i]);
                const ultimo = total - 1;

                fila.actual = v(ultimo);
                fila.presente = fila.valores[ultimo] !== null;
                fila.delta = total > 1 ? v(ultimo) - v(ultimo - 1) : 0;
                fila.deltaTotal = v(ultimo) - v(0);

                let movido = false;
                let saltos = 0;
                for (let i = 1; i < total; i++) {
                    if (v(i) !== v(i - 1)) { movido = true; saltos++; }
                }
                fila.movido = movido;
                fila.saltos = saltos;

                fila.negHoy = v(ultimo) < 0;
                fila.negAyer = total > 1 && v(ultimo - 1) < 0;
                fila.nuevoNeg = fila.negHoy && !fila.negAyer;
                fila.resuelto = !fila.negHoy && fila.negAyer;

                let seguidos = 0;
                for (let i = ultimo; i >= 0; i--) {
                    if (v(i) < 0) seguidos++; else break;
                }
                fila.diasNeg = seguidos;
                fila.apareció = total > 1 && fila.valores[ultimo] !== null && fila.valores[ultimo - 1] === null;
                fila.desapareció = total > 1 && fila.valores[ultimo] === null && fila.valores[ultimo - 1] !== null;
            });

            return { columnas: columnas, filas: filas };
        }

        /** Cifras de cabecera del panel */
        function calcularResumen(matriz, medida) {
            const columnas = matriz.columnas;
            const ultimo = columnas.length - 1;
            const dia = columnas[ultimo];
            const previo = ultimo > 0 ? columnas[ultimo - 1] : null;

            const totalDe = d => (medida === 'total' ? d.resumen.totalDisp : d.resumen.fisico);
            const negDe = d => (medida === 'total' ? d.resumen.negTotal : d.resumen.negFisico);
            const udsNegDe = d => (medida === 'total' ? d.resumen.udsNegTotal : d.resumen.udsNegFisico);

            return {
                dias: columnas.length,
                fecha: dia ? dia.fecha : '',
                guardado: dia ? dia.guardado : '',
                stock: dia ? totalDe(dia) : 0,
                stockPrevio: previo ? totalDe(previo) : null,
                negativos: dia ? negDe(dia) : 0,
                negativosPrevio: previo ? negDe(previo) : null,
                unidadesNeg: dia ? udsNegDe(dia) : 0,
                nuevosNeg: matriz.filas.filter(f => f.nuevoNeg).length,
                resueltos: matriz.filas.filter(f => f.resuelto).length,
                conMovimiento: matriz.filas.filter(f => f.movido).length,
                unidades: matriz.filas.length,
                sinPallet: dia ? dia.resumen.sinPallet : 0,
                almacenes: dia ? (dia.resumen.almacenes || []) : []
            };
        }

        /* ===================== Elementos ===================== */

        const $ = id => document.getElementById(id);

        function el(tag, clase, texto) {
            const nodo = document.createElement(tag);
            if (clase) nodo.className = clase;
            if (texto !== undefined && texto !== null) nodo.textContent = texto;
            return nodo;
        }

        /* ===================== Panel: abrir y cerrar ===================== */

        function abrir() {
            document.body.classList.add('view-kardex');
            const panel = $('kardex-panel');
            if (panel) panel.scrollIntoView({ block: 'start' });
            actualizarBotonPanel();
            const fecha = $('kx-fecha');
            if (fecha && !fecha.value) fecha.value = hoyISO();
            cargar();
        }

        function cerrar() {
            document.body.classList.remove('view-kardex');
            actualizarBotonPanel();
        }

        function alternar() {
            if (document.body.classList.contains('view-kardex')) cerrar(); else abrir();
        }

        function actualizarBotonPanel() {
            const boton = $('kardex-btn');
            if (!boton) return;
            const abierto = document.body.classList.contains('view-kardex');
            const etiqueta = boton.querySelector('span');
            if (etiqueta) etiqueta.textContent = t(abierto ? 'kx.back' : 'kx.open');
            boton.setAttribute('aria-pressed', abierto ? 'true' : 'false');
        }

        /* ===================== Carga de datos ===================== */

        function cargar() {
            const estado = $('kx-estado');
            if (estado) estado.textContent = t('kx.loading');
            return InventorySystem.KardexStore.cargar().then(resultado => {
                dias = resultado.dias || [];
                origen = resultado.origen;
                pintarEstado(resultado);
                render();
                return resultado;
            });
        }

        function pintarEstado(resultado) {
            const estado = $('kx-estado');
            if (!estado) return;
            estado.textContent = '';

            const chip = el('span', 'kx-chip');
            if (resultado.origen === 'nube') {
                chip.classList.add('kx-chip-ok');
                chip.textContent = t('kx.source.cloud');
            } else if (resultado.aviso === 'sin-clave') {
                chip.classList.add('kx-chip-warn');
                chip.textContent = t('kx.source.noKey');
            } else {
                chip.classList.add('kx-chip-warn');
                chip.textContent = t('kx.source.local');
            }
            estado.appendChild(chip);

            const cuenta = el('span', 'kx-chip', tn('kx.daysSaved', dias.length, { max: MAX_DIAS }));
            estado.appendChild(cuenta);

            if (resultado.aviso && resultado.aviso !== 'sin-clave') {
                const aviso = el('span', 'kx-chip kx-chip-warn', t('kx.source.offline'));
                aviso.title = resultado.mensaje || '';
                estado.appendChild(aviso);
            }
        }

        /* ===================== Captura ===================== */

        function textoDelPegado(evento) {
            if (!evento.clipboardData) return '';
            return evento.clipboardData.getData('text/plain') || '';
        }

        function procesarTexto(texto) {
            const filas = filasDesdeTexto(texto);
            if (filas.length < 2) {
                InventorySystem.Utils.showError(t('kx.paste.empty'), t('kx.paste.empty.detail'));
                return;
            }

            const lectura = InventorySystem.Inventory.parseRows(filas);
            if (!lectura.valid) {
                if (lectura.missing && lectura.missing.length > 0) {
                    InventorySystem.Utils.showError(
                        t('kx.paste.missing'),
                        t('msg.missing.detail', { list: lectura.missing.join(t('msg.missing.join')) })
                    );
                } else {
                    InventorySystem.Utils.showError(t('kx.paste.unknown'), t('kx.paste.unknown.detail'));
                }
                return;
            }
            if (lectura.items.length === 0) {
                InventorySystem.Utils.showError(t('kx.paste.noRows'), t('kx.paste.empty.detail'));
                return;
            }

            usarItems(lectura.items, lectura.language, t('kx.origin.paste'));
        }

        function usarArchivoCargado() {
            const items = InventorySystem.Inventory.getInventoryData();
            if (!items || items.length === 0) {
                InventorySystem.Utils.showError(t('kx.use.none'), t('kx.use.none.detail'));
                return;
            }
            const fuente = InventorySystem.Inventory.getSourceInfo();
            usarItems(items, fuente ? fuente.language : 'es',
                t('kx.origin.file', { name: fuente ? fuente.fileName : '' }));
        }

        function usarItems(items, idioma, nota) {
            const campoFecha = $('kx-fecha');
            const fecha = campoFecha && campoFecha.value ? campoFecha.value : hoyISO();
            pendiente = prepararDia(items, fecha, idioma, nota);
            pintarPendiente();
            InventorySystem.Utils.showToast('info', t('kx.read.ok', { n: fmt(items.length) }), t('kx.read.next'));
        }

        function pintarPendiente() {
            const caja = $('kx-preview');
            const boton = $('kx-guardar');
            if (!caja) return;
            caja.textContent = '';

            if (!pendiente) {
                caja.classList.add('hidden');
                if (boton) boton.disabled = true;
                return;
            }

            caja.classList.remove('hidden');
            if (boton) boton.disabled = false;

            const r = pendiente.resumen;
            const datos = [
                [t('kx.prev.rows'), fmt(pendiente.filas)],
                [t('kx.prev.units'), fmt(pendiente.u.length)],
                [t('kx.prev.codes'), fmt(r.codigos)],
                [t('kx.prev.pallets'), fmt(r.pallets)],
                [t('kx.prev.noPallet'), fmt(r.sinPallet)],
                [t('kx.prev.physical'), fmt(r.fisico)],
                [t('kx.prev.available'), fmt(r.totalDisp)],
                [t('kx.prev.negPhysical'), fmt(r.negFisico)],
                [t('kx.prev.negAvailable'), fmt(r.negTotal)]
            ];

            const cabecera = el('div', 'kx-prev-head');
            cabecera.appendChild(el('strong', '', fechaLarga(pendiente.fecha)));
            if (pendiente.nota) cabecera.appendChild(el('span', 'kx-prev-note', pendiente.nota));
            if (r.almacenes.length > 0) {
                cabecera.appendChild(el('span', 'kx-prev-note',
                    t('kx.prev.warehouses', { list: r.almacenes.join(', ') })));
            }
            caja.appendChild(cabecera);

            const rejilla = el('dl', 'kx-prev-grid');
            datos.forEach(par => {
                rejilla.appendChild(el('dt', '', par[0]));
                rejilla.appendChild(el('dd', '', par[1]));
            });
            caja.appendChild(rejilla);

            const yaExiste = dias.some(d => d.fecha === pendiente.fecha);
            if (yaExiste) {
                caja.appendChild(el('p', 'kx-prev-warn', t('kx.prev.exists', { date: fechaCorta(pendiente.fecha) })));
            }
        }

        function limpiarPendiente() {
            pendiente = null;
            const zona = $('kx-paste');
            if (zona) zona.value = '';
            pintarPendiente();
        }

        /* ===================== Guardar ===================== */

        function guardarPendiente() {
            if (!pendiente) return;
            const campoFecha = $('kx-fecha');
            if (campoFecha && campoFecha.value) pendiente.fecha = campoFecha.value;

            const existente = dias.filter(d => d.fecha === pendiente.fecha)[0];
            const reemplaza = !!existente;

            const lineas = [t('kx.confirm.sheets')];
            if (reemplaza) {
                lineas.push(t('kx.confirm.replace', {
                    date: fechaCorta(existente.fecha),
                    time: horaCorta(existente.guardado),
                    rows: fmt(existente.filas)
                }));
            }
            if (!reemplaza && dias.length >= MAX_DIAS) {
                const masViejo = dias[dias.length - 1];
                lineas.push(t('kx.confirm.drop', { date: fechaCorta(masViejo.fecha) }));
            }

            confirmar({
                titulo: reemplaza ? t('kx.confirm.titleReplace') : t('kx.confirm.title'),
                subtitulo: fechaLarga(pendiente.fecha),
                lineas: lineas,
                casilla: t('kx.confirm.check'),
                aceptar: reemplaza ? t('kx.confirm.okReplace') : t('kx.confirm.ok'),
                peligro: reemplaza
            }).then(aceptado => {
                if (!aceptado) return;
                InventorySystem.Utils.showLoading(true);
                return InventorySystem.KardexStore.guardar(pendiente, true)
                    .then(resultado => {
                        dias = resultado.dias || dias;
                        origen = resultado.origen;
                        limpiarPendiente();
                        pintarEstado({ origen: resultado.origen, aviso: resultado.aviso, mensaje: resultado.mensaje });
                        render();

                        const detalle = [];
                        if (resultado.reemplazado) detalle.push(t('kx.saved.replaced'));
                        if (resultado.eliminados && resultado.eliminados.length > 0) {
                            detalle.push(t('kx.saved.dropped', {
                                list: resultado.eliminados.map(fechaCorta).join(', ')
                            }));
                        }
                        if (resultado.origen !== 'nube') {
                            if (resultado.aviso === 'sin-clave') {
                                // El recordatorio de la clave, una sola vez por sesión
                                if (!avisoClaveMostrado) {
                                    avisoClaveMostrado = true;
                                    detalle.push(t('kx.saved.noKey'));
                                }
                            } else {
                                detalle.push(t('kx.saved.localOnly'));
                            }
                        }
                        InventorySystem.Utils.showSuccess(t('kx.saved'), detalle.join(' '));
                    })
                    .catch(error => {
                        if (error && error.codigo === 'clave') {
                            InventorySystem.Utils.showError(t('kx.key.bad'), t('kx.key.bad.detail'));
                            pedirClave();
                        } else {
                            InventorySystem.Utils.showError(t('kx.saved.fail'), String(error && error.message || error));
                        }
                    })
                    .then(() => InventorySystem.Utils.showLoading(false));
            });
        }

        function borrarDia(fecha) {
            confirmar({
                titulo: t('kx.delete.title'),
                subtitulo: fechaLarga(fecha),
                lineas: [t('kx.delete.text')],
                aceptar: t('kx.delete.ok'),
                peligro: true
            }).then(aceptado => {
                if (!aceptado) return;
                InventorySystem.Utils.showLoading(true);
                InventorySystem.KardexStore.borrar(fecha)
                    .then(() => cargar())
                    .then(() => InventorySystem.Utils.showToast('info', t('kx.delete.done', { date: fechaCorta(fecha) })))
                    .catch(error => InventorySystem.Utils.showError(t('kx.delete.fail'), String(error.message || error)))
                    .then(() => InventorySystem.Utils.showLoading(false));
            });
        }

        /* ===================== Clave de administrador ===================== */

        function pedirClave() {
            const actual = InventorySystem.KardexStore.getClave();
            const campo = el('input', 'kx-input');
            campo.type = 'password';
            campo.value = actual;
            campo.autocomplete = 'off';
            campo.placeholder = t('kx.key.placeholder');

            confirmar({
                titulo: t('kx.key.title'),
                lineas: [t('kx.key.text')],
                extra: campo,
                aceptar: t('kx.key.ok'),
                enfocar: campo
            }).then(aceptado => {
                if (!aceptado) return;
                const valor = campo.value.trim();
                if (!valor) {
                    InventorySystem.KardexStore.setClave('');
                    cargar();
                    return;
                }
                InventorySystem.Utils.showLoading(true);
                InventorySystem.KardexStore.probarClave(valor).then(resultado => {
                    InventorySystem.Utils.showLoading(false);
                    if (resultado.ok) {
                        InventorySystem.KardexStore.setClave(valor);
                        InventorySystem.Utils.showSuccess(t('kx.key.ok.done'));
                        cargar();
                    } else if (resultado.codigo === 'clave') {
                        InventorySystem.Utils.showError(t('kx.key.bad'), t('kx.key.bad.detail'));
                    } else if (resultado.codigo === 'sin-configurar') {
                        InventorySystem.Utils.showError(t('kx.key.noEnv'), resultado.mensaje);
                    } else {
                        InventorySystem.Utils.showError(t('kx.key.noFunction'), t('kx.key.noFunction.detail'));
                    }
                });
            });
        }

        /* ===================== Diálogo de confirmación ===================== */

        function confirmar(opciones) {
            return new Promise(resolve => {
                const fondo = el('div', 'kx-modal');
                fondo.setAttribute('role', 'dialog');
                fondo.setAttribute('aria-modal', 'true');

                const caja = el('div', 'kx-modal-box');
                caja.appendChild(el('h3', '', opciones.titulo));
                if (opciones.subtitulo) caja.appendChild(el('p', 'kx-modal-sub', opciones.subtitulo));

                (opciones.lineas || []).forEach(linea => {
                    caja.appendChild(el('p', 'kx-modal-line', linea));
                });
                if (opciones.extra) caja.appendChild(opciones.extra);

                let casilla = null;
                if (opciones.casilla) {
                    const etiqueta = el('label', 'kx-check');
                    casilla = el('input');
                    casilla.type = 'checkbox';
                    etiqueta.appendChild(casilla);
                    etiqueta.appendChild(el('span', '', opciones.casilla));
                    caja.appendChild(etiqueta);
                }

                const pie = el('div', 'kx-modal-foot');
                const cancelar = el('button', 'btn btn-quiet', t('kx.cancel'));
                cancelar.type = 'button';
                if (opciones.sinCancelar) cancelar.classList.add('hidden');
                const aceptar = el('button', 'btn ' + (opciones.peligro ? 'btn-danger' : 'btn-primary'),
                    opciones.aceptar || t('kx.confirm.ok'));
                aceptar.type = 'button';
                if (casilla) {
                    aceptar.disabled = true;
                    casilla.addEventListener('change', () => { aceptar.disabled = !casilla.checked; });
                }
                pie.appendChild(cancelar);
                pie.appendChild(aceptar);
                caja.appendChild(pie);
                fondo.appendChild(caja);
                document.body.appendChild(fondo);

                function cerrarModal(valor) {
                    document.removeEventListener('keydown', alTeclado);
                    if (fondo.parentNode) fondo.parentNode.removeChild(fondo);
                    resolve(valor);
                }
                function alTeclado(evento) {
                    if (evento.key === 'Escape') cerrarModal(false);
                }

                cancelar.addEventListener('click', () => cerrarModal(false));
                aceptar.addEventListener('click', () => cerrarModal(true));
                fondo.addEventListener('click', evento => { if (evento.target === fondo) cerrarModal(false); });
                document.addEventListener('keydown', alTeclado);

                (opciones.enfocar || aceptar).focus();
            });
        }

        /* ===================== Dibujo del panel ===================== */

        function render() {
            const vacio = $('kx-empty');
            const cuerpo = $('kx-body');
            if (dias.length === 0) {
                if (vacio) vacio.classList.remove('hidden');
                if (cuerpo) cuerpo.classList.add('hidden');
                pintarDias();
                return;
            }
            if (vacio) vacio.classList.add('hidden');
            if (cuerpo) cuerpo.classList.remove('hidden');

            const matriz = construirMatriz(vista.medida);
            const resumen = calcularResumen(matriz, vista.medida);

            pintarDias();
            pintarTarjetas(resumen, matriz);
            pintarGraficos(matriz);
            pintarFiltros(resumen);
            pintarTabla(matriz);
        }

        function pintarDias() {
            const lista = $('kx-days');
            if (!lista) return;
            lista.textContent = '';

            if (dias.length === 0) {
                lista.appendChild(el('p', 'kx-muted', t('kx.days.none')));
                return;
            }

            dias.forEach(dia => {
                const tarjeta = el('div', 'kx-day');
                const cabecera = el('div', 'kx-day-head');
                cabecera.appendChild(el('strong', '', fechaCorta(dia.fecha)));
                const quitar = el('button', 'kx-day-del', '×');
                quitar.type = 'button';
                quitar.title = t('kx.days.delete');
                quitar.setAttribute('aria-label', t('kx.days.delete') + ' ' + dia.fecha);
                quitar.addEventListener('click', () => borrarDia(dia.fecha));
                cabecera.appendChild(quitar);
                tarjeta.appendChild(cabecera);

                const r = dia.resumen || {};
                const stock = vista.medida === 'total' ? r.totalDisp : r.fisico;
                const negativos = vista.medida === 'total' ? r.negTotal : r.negFisico;
                tarjeta.appendChild(el('div', 'kx-day-main', fmt(stock || 0)));
                tarjeta.appendChild(el('div', 'kx-day-sub', t('kx.days.rows', { n: fmt(dia.filas) })));
                const neg = el('div', 'kx-day-neg', t('kx.days.neg', { n: fmt(negativos || 0) }));
                if ((negativos || 0) > 0) neg.classList.add('is-neg');
                tarjeta.appendChild(neg);
                tarjeta.appendChild(el('div', 'kx-day-sub', horaCorta(dia.guardado)));
                lista.appendChild(tarjeta);
            });
        }

        function tarjeta(titulo, valor, detalle, clase) {
            const caja = el('div', 'kx-card' + (clase ? ' ' + clase : ''));
            caja.appendChild(el('h4', '', titulo));
            caja.appendChild(el('div', 'kx-card-value', valor));
            if (detalle) caja.appendChild(el('div', 'kx-card-detail', detalle));
            return caja;
        }

        function pintarTarjetas(resumen, matriz) {
            const zona = $('kx-cards');
            if (!zona) return;
            zona.textContent = '';

            const variacion = resumen.stockPrevio === null ? null : resumen.stock - resumen.stockPrevio;
            zona.appendChild(tarjeta(
                t('kx.card.stock'),
                fmt(resumen.stock),
                variacion === null ? t('kx.card.firstDay') : t('kx.card.vsPrev', { v: conSigno(variacion) })
            ));

            zona.appendChild(tarjeta(
                t('kx.card.negatives'),
                fmt(resumen.negativos),
                t('kx.card.negUnits', { n: fmt(Math.abs(resumen.unidadesNeg)) }),
                resumen.negativos > 0 ? 'is-neg' : ''
            ));

            zona.appendChild(tarjeta(
                t('kx.card.newNeg'),
                fmt(resumen.nuevosNeg),
                t('kx.card.newNeg.detail'),
                resumen.nuevosNeg > 0 ? 'is-neg' : ''
            ));

            zona.appendChild(tarjeta(
                t('kx.card.solved'),
                fmt(resumen.resueltos),
                t('kx.card.solved.detail'),
                resumen.resueltos > 0 ? 'is-ok' : ''
            ));

            zona.appendChild(tarjeta(
                t('kx.card.moved'),
                fmt(resumen.conMovimiento),
                t('kx.card.moved.detail', { n: fmt(resumen.unidades) })
            ));

            zona.appendChild(tarjeta(
                t('kx.card.noPallet'),
                fmt(matriz.filas.filter(f => !f.pallet && f.presente).length),
                t('kx.card.noPallet.detail')
            ));
        }

        function colores() {
            const estilo = getComputedStyle(document.body);
            const leer = (nombre, respaldo) => (estilo.getPropertyValue(nombre) || '').trim() || respaldo;
            return {
                linea: leer('--ink', '#17212b'),
                negativo: leer('--red', '#c4281c'),
                verde: leer('--green', '#1d7a4c'),
                texto: leer('--steel', '#5a6875'),
                reja: leer('--line-soft', '#e8ecef')
            };
        }

        function pintarGraficos(matriz) {
            if (typeof Chart === 'undefined') return;
            const c = colores();
            const etiquetas = matriz.columnas.map(d => fechaCorta(d.fecha));
            const serieStock = matriz.columnas.map(d =>
                vista.medida === 'total' ? d.resumen.totalDisp : d.resumen.fisico);
            const serieNeg = matriz.columnas.map(d =>
                vista.medida === 'total' ? d.resumen.negTotal : d.resumen.negFisico);
            const serieUds = matriz.columnas.map(d =>
                Math.abs(vista.medida === 'total' ? d.resumen.udsNegTotal : d.resumen.udsNegFisico));

            const comunes = {
                responsive: true,
                maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                plugins: { legend: { labels: { color: c.texto } } },
                scales: {
                    x: { ticks: { color: c.texto }, grid: { color: c.reja } },
                    y: { ticks: { color: c.texto }, grid: { color: c.reja } }
                }
            };

            if (graficos.stock) graficos.stock.destroy();
            const lienzoStock = $('kx-chart-stock');
            if (lienzoStock) {
                graficos.stock = new Chart(lienzoStock, {
                    type: 'line',
                    data: {
                        labels: etiquetas,
                        datasets: [{
                            label: t(vista.medida === 'total' ? 'kx.measure.total' : 'kx.measure.physical'),
                            data: serieStock,
                            borderColor: c.linea,
                            backgroundColor: c.linea,
                            tension: 0.25,
                            fill: false,
                            pointRadius: 4
                        }]
                    },
                    options: comunes
                });
            }

            if (graficos.neg) graficos.neg.destroy();
            const lienzoNeg = $('kx-chart-neg');
            if (lienzoNeg) {
                graficos.neg = new Chart(lienzoNeg, {
                    type: 'bar',
                    data: {
                        labels: etiquetas,
                        datasets: [
                            {
                                label: t('kx.chart.negUnitsCount'),
                                data: serieNeg,
                                backgroundColor: c.negativo,
                                yAxisID: 'y'
                            },
                            {
                                label: t('kx.chart.negQty'),
                                data: serieUds,
                                type: 'line',
                                borderColor: c.linea,
                                backgroundColor: c.linea,
                                tension: 0.25,
                                yAxisID: 'y1'
                            }
                        ]
                    },
                    options: Object.assign({}, comunes, {
                        scales: {
                            x: { ticks: { color: c.texto }, grid: { color: c.reja } },
                            y: { position: 'left', ticks: { color: c.texto }, grid: { color: c.reja } },
                            y1: { position: 'right', ticks: { color: c.texto }, grid: { drawOnChartArea: false } }
                        }
                    })
                });
            }
        }

        function pintarFiltros(resumen) {
            const selAlmacen = $('kx-almacen');
            if (selAlmacen) {
                const anterior = vista.almacen;
                selAlmacen.textContent = '';
                const todos = el('option', '', t('ms.all'));
                todos.value = '';
                selAlmacen.appendChild(todos);
                (resumen.almacenes || []).forEach(almacen => {
                    const opcion = el('option', '', almacen);
                    opcion.value = almacen;
                    selAlmacen.appendChild(opcion);
                });
                selAlmacen.value = anterior;
            }
            const selMedida = $('kx-medida');
            if (selMedida) selMedida.value = vista.medida;
            const selTipo = $('kx-tipo');
            if (selTipo) selTipo.value = vista.tipo;
            const selOrden = $('kx-orden');
            if (selOrden) selOrden.value = vista.orden;
        }

        function filtrar(filas) {
            const texto = InventorySystem.Utils.normalizeText(vista.busqueda);
            return filas.filter(fila => {
                if (vista.almacen && fila.almacen !== vista.almacen) return false;

                switch (vista.tipo) {
                    case 'mov': if (!fila.movido) return false; break;
                    case 'neg': if (!fila.negHoy) return false; break;
                    case 'nuevoNeg': if (!fila.nuevoNeg) return false; break;
                    case 'resuelto': if (!fila.resuelto) return false; break;
                    case 'conPallet': if (!fila.pallet) return false; break;
                    case 'sinPallet': if (fila.pallet) return false; break;
                    default: break;
                }

                if (texto) {
                    const campos = InventorySystem.Utils.normalizeText(
                        fila.codigo + ' ' + fila.nombre + ' ' + fila.pallet + ' ' + fila.almacen);
                    if (campos.indexOf(texto) === -1) return false;
                }
                return true;
            });
        }

        function ordenarFilas(filas) {
            const copia = filas.slice();
            switch (vista.orden) {
                case 'negativo':
                    copia.sort((a, b) => a.actual - b.actual);
                    break;
                case 'diasNeg':
                    copia.sort((a, b) => b.diasNeg - a.diasNeg || a.actual - b.actual);
                    break;
                case 'codigo':
                    copia.sort((a, b) => String(a.codigo).localeCompare(String(b.codigo), undefined, { numeric: true })
                        || String(a.pallet).localeCompare(String(b.pallet)));
                    break;
                case 'stock':
                    copia.sort((a, b) => b.actual - a.actual);
                    break;
                default:
                    copia.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.actual - b.actual);
            }
            return copia;
        }

        function pintarTabla(matriz) {
            const tabla = $('kx-table');
            if (!tabla) return;

            const filtradas = ordenarFilas(filtrar(matriz.filas));
            const paginas = Math.max(1, Math.ceil(filtradas.length / FILAS_POR_PAGINA));
            if (vista.pagina > paginas) vista.pagina = paginas;
            const desde = (vista.pagina - 1) * FILAS_POR_PAGINA;
            const visibles = filtradas.slice(desde, desde + FILAS_POR_PAGINA);

            const cabecera = tabla.querySelector('thead tr');
            cabecera.textContent = '';
            [t('kx.col.code'), t('kx.col.name'), t('kx.col.warehouse'), t('kx.col.pallet')].forEach(titulo => {
                const celda = el('th', '', titulo);
                celda.scope = 'col';
                cabecera.appendChild(celda);
            });
            matriz.columnas.forEach(dia => {
                const celda = el('th', 'num', fechaCorta(dia.fecha));
                celda.scope = 'col';
                celda.title = fechaLarga(dia.fecha);
                cabecera.appendChild(celda);
            });
            [t('kx.col.delta'), t('kx.col.deltaTotal'), t('kx.col.state')].forEach(titulo => {
                const celda = el('th', 'num', titulo);
                celda.scope = 'col';
                cabecera.appendChild(celda);
            });

            const cuerpo = tabla.querySelector('tbody');
            cuerpo.textContent = '';

            visibles.forEach(fila => {
                const tr = el('tr');
                if (fila.negHoy) tr.classList.add('kx-row-neg');

                const codigo = el('td', '', fila.codigo);
                codigo.appendChild(el('span', 'kx-row-open', ' ↗'));
                tr.appendChild(codigo);
                tr.appendChild(el('td', '', fila.nombre || '—'));
                tr.appendChild(el('td', '', fila.almacen || '—'));
                tr.appendChild(el('td', '', fila.pallet || t('kx.row.noPallet')));

                fila.valores.forEach(valor => {
                    const celda = el('td', 'num', valor === null ? '—' : fmt(valor));
                    if (valor !== null && valor < 0) celda.classList.add('is-neg');
                    if (valor === null) celda.classList.add('kx-muted');
                    tr.appendChild(celda);
                });

                const delta = el('td', 'num', conSigno(fila.delta));
                if (fila.delta < 0) delta.classList.add('is-neg');
                if (fila.delta > 0) delta.classList.add('is-ok');
                tr.appendChild(delta);

                const deltaTotal = el('td', 'num', conSigno(fila.deltaTotal));
                if (fila.deltaTotal < 0) deltaTotal.classList.add('is-neg');
                if (fila.deltaTotal > 0) deltaTotal.classList.add('is-ok');
                tr.appendChild(deltaTotal);

                const estado = el('td', 'num');
                if (fila.nuevoNeg) estado.appendChild(el('span', 'kx-tag kx-tag-neg', t('kx.tag.newNeg')));
                else if (fila.negHoy) estado.appendChild(el('span', 'kx-tag kx-tag-neg',
                    tn('kx.tag.negDays', fila.diasNeg)));
                else if (fila.resuelto) estado.appendChild(el('span', 'kx-tag kx-tag-ok', t('kx.tag.solved')));
                else if (fila.desapareció) estado.appendChild(el('span', 'kx-tag', t('kx.tag.gone')));
                else if (fila.apareció) estado.appendChild(el('span', 'kx-tag', t('kx.tag.new')));
                else if (!fila.movido) estado.appendChild(el('span', 'kx-tag', t('kx.tag.still')));
                tr.appendChild(estado);

                tr.addEventListener('click', () => verDetalle(fila, matriz.columnas));
                cuerpo.appendChild(tr);
            });

            if (visibles.length === 0) {
                const tr = el('tr');
                const celda = el('td', 'kx-muted', t('kx.table.empty'));
                celda.colSpan = 7 + matriz.columnas.length;
                tr.appendChild(celda);
                cuerpo.appendChild(tr);
            }

            const cuenta = $('kx-count');
            if (cuenta) {
                cuenta.textContent = t('kx.table.count', {
                    n: fmt(filtradas.length),
                    total: fmt(matriz.filas.length)
                });
            }
            pintarPaginacion(paginas);
        }

        function pintarPaginacion(paginas) {
            const zona = $('kx-pagination');
            if (!zona) return;
            zona.textContent = '';
            if (paginas <= 1) return;

            const boton = (texto, destino, activo, desactivado) => {
                const b = el('button', 'kx-page' + (activo ? ' is-active' : ''), texto);
                b.type = 'button';
                b.disabled = !!desactivado;
                b.addEventListener('click', () => { vista.pagina = destino; render(); });
                return b;
            };

            zona.appendChild(boton('‹', vista.pagina - 1, false, vista.pagina === 1));
            const desde = Math.max(1, vista.pagina - 2);
            const hasta = Math.min(paginas, desde + 4);
            for (let i = desde; i <= hasta; i++) {
                zona.appendChild(boton(String(i), i, i === vista.pagina));
            }
            zona.appendChild(boton('›', vista.pagina + 1, false, vista.pagina === paginas));
        }

        function verDetalle(fila, columnas) {
            const caja = el('div', 'kx-detail');
            const tabla = el('table', 'data-table');
            const thead = el('thead');
            const trh = el('tr');
            [t('kx.col.day'), t('kx.measure.physical'), t('kx.measure.total'), t('kx.col.onOrder'), t('kx.col.delta')]
                .forEach(titulo => {
                    const th = el('th', '', titulo);
                    th.scope = 'col';
                    trh.appendChild(th);
                });
            thead.appendChild(trh);
            tabla.appendChild(thead);

            const tbody = el('tbody');
            let previo = null;
            columnas.forEach((dia, indice) => {
                const unidad = dia.u.filter(u =>
                    u[U_COD] === fila.codigo && u[U_ALM] === fila.almacen && u[U_PAL] === fila.pallet)[0];
                const tr = el('tr');
                tr.appendChild(el('td', '', fechaCorta(dia.fecha)));
                tr.appendChild(el('td', 'num', unidad ? fmt(unidad[U_FIS]) : '—'));
                tr.appendChild(el('td', 'num', unidad ? fmt(unidad[U_TOT]) : '—'));
                tr.appendChild(el('td', 'num', unidad ? fmt(unidad[U_PED]) : '—'));
                const actual = fila.valores[indice] === null ? 0 : fila.valores[indice];
                tr.appendChild(el('td', 'num', previo === null ? '—' : conSigno(actual - previo)));
                previo = actual;
                tbody.appendChild(tr);
            });
            tabla.appendChild(tbody);
            caja.appendChild(tabla);

            confirmar({
                titulo: fila.codigo + ' · ' + (fila.pallet || t('kx.row.noPallet')),
                subtitulo: (fila.nombre || '') + (fila.almacen ? ' · ' + fila.almacen : ''),
                lineas: [],
                extra: caja,
                aceptar: t('action.close'),
                sinCancelar: true
            });
        }

        /* ===================== Exportar ===================== */

        function exportarCSV() {
            const matriz = construirMatriz(vista.medida);
            const filas = ordenarFilas(filtrar(matriz.filas));
            const sep = InventorySystem.I18n.getLang() === 'en' ? ',' : ';';

            const cabecera = [t('kx.col.code'), t('kx.col.name'), t('kx.col.warehouse'), t('kx.col.pallet')]
                .concat(matriz.columnas.map(d => d.fecha))
                .concat([t('kx.col.delta'), t('kx.col.deltaTotal'), t('kx.col.negDays')]);

            const escapar = valor => {
                const texto = String(valor === null || valor === undefined ? '' : valor);
                return /["\n;,]/.test(texto) ? '"' + texto.replace(/"/g, '""') + '"' : texto;
            };

            const lineas = [cabecera.map(escapar).join(sep)];
            filas.forEach(fila => {
                const celdas = [fila.codigo, fila.nombre, fila.almacen, fila.pallet]
                    .concat(fila.valores.map(v => (v === null ? '' : v)))
                    .concat([fila.delta, fila.deltaTotal, fila.diasNeg]);
                lineas.push(celdas.map(escapar).join(sep));
            });

            const blob = new Blob(['﻿' + lineas.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
            const enlace = document.createElement('a');
            enlace.href = URL.createObjectURL(blob);
            enlace.download = 'kardex-' + (matriz.columnas.length ? matriz.columnas[matriz.columnas.length - 1].fecha : hoyISO()) + '.csv';
            document.body.appendChild(enlace);
            enlace.click();
            document.body.removeChild(enlace);
            URL.revokeObjectURL(enlace.href);
        }

        /* ===================== Arranque ===================== */

        function init() {
            if (iniciado) return;
            iniciado = true;

            const panel = $('kardex-panel');
            if (!panel) return;

            const boton = $('kardex-btn');
            if (boton) boton.addEventListener('click', alternar);
            const volver = $('kx-volver');
            if (volver) volver.addEventListener('click', cerrar);

            const fecha = $('kx-fecha');
            if (fecha) {
                fecha.value = hoyISO();
                fecha.max = hoyISO();
                fecha.addEventListener('change', () => {
                    if (pendiente) { pendiente.fecha = fecha.value || hoyISO(); pintarPendiente(); }
                });
            }

            const zona = $('kx-paste');
            if (zona) {
                zona.addEventListener('paste', evento => {
                    evento.preventDefault();
                    procesarTexto(textoDelPegado(evento));
                });
                zona.addEventListener('drop', evento => evento.preventDefault());
            }

            // Pegar en cualquier punto del panel, no solo dentro del cuadro
            document.addEventListener('paste', evento => {
                if (!document.body.classList.contains('view-kardex')) return;
                const destino = evento.target;
                if (destino && destino !== zona && /^(INPUT|TEXTAREA)$/.test(destino.tagName)) return;
                evento.preventDefault();
                procesarTexto(textoDelPegado(evento));
            });

            const usar = $('kx-usar-archivo');
            if (usar) usar.addEventListener('click', usarArchivoCargado);
            const limpiar = $('kx-limpiar');
            if (limpiar) limpiar.addEventListener('click', limpiarPendiente);
            const guardar = $('kx-guardar');
            if (guardar) guardar.addEventListener('click', guardarPendiente);
            const clave = $('kx-clave-btn');
            if (clave) clave.addEventListener('click', pedirClave);
            const exportar = $('kx-export');
            if (exportar) exportar.addEventListener('click', exportarCSV);

            const medida = $('kx-medida');
            if (medida) medida.addEventListener('change', () => {
                vista.medida = medida.value;
                vista.pagina = 1;
                render();
            });
            const tipo = $('kx-tipo');
            if (tipo) tipo.addEventListener('change', () => {
                vista.tipo = tipo.value;
                vista.pagina = 1;
                render();
            });
            const almacen = $('kx-almacen');
            if (almacen) almacen.addEventListener('change', () => {
                vista.almacen = almacen.value;
                vista.pagina = 1;
                render();
            });
            const orden = $('kx-orden');
            if (orden) orden.addEventListener('change', () => {
                vista.orden = orden.value;
                render();
            });
            const busqueda = $('kx-buscar');
            if (busqueda) {
                busqueda.addEventListener('input', InventorySystem.Utils.debounce(() => {
                    vista.busqueda = busqueda.value;
                    vista.pagina = 1;
                    render();
                }, 250));
            }

            if (InventorySystem.I18n) {
                InventorySystem.I18n.onChange(() => {
                    actualizarBotonPanel();
                    if (pendiente) pintarPendiente();
                    if (document.body.classList.contains('view-kardex')) render();
                });
            }

            actualizarBotonPanel();
        }

        return {
            init,
            abrir,
            cerrar,
            alternar,
            cargar,
            // Útiles para pruebas
            prepararDia,
            filasDesdeTexto,
            construirMatriz,
            getDias: () => dias,
            setDias: nuevos => { dias = nuevos || []; }
        };
    })();
})(window.InventorySystem || (window.InventorySystem = {}));
