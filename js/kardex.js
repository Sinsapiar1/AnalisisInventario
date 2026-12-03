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
        let vistaNeg = {
            estado: 'activos',   // activos | resueltos | todos
            soloAlerta: false,   // solo los que pasan del plazo
            umbral: 2,           // días hábiles que se consideran normales
            almacen: '',
            busqueda: '',
            ceros: false,       // mostrar las celdas vacías como 0
            pagina: 1
        };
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

        /**
         * Días hábiles entre dos fechas, contando las dos (sábados y domingos fuera).
         * Es la medida del plazo: lo normal es que un negativo no dure más de dos.
         */
        function diasHabilesEntre(desdeISO, hastaISO) {
            const dia = fechaDesdeISO(desdeISO);
            const fin = fechaDesdeISO(hastaISO);
            let cuenta = 0;
            while (dia <= fin) {
                const semana = dia.getDay();
                if (semana !== 0 && semana !== 6) cuenta++;
                dia.setDate(dia.getDate() + 1);
            }
            return cuenta;
        }

        function conSigno(n) {
            if (n === null || n === undefined) return '—';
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
        function prepararDia(items, fecha, idioma, nota, campos, parcialForzado) {
            // El reporte de negativos trae «Disponible»; el export de Axapta, «Total disponible»
            const usarAvailable = campos && campos.indexOf('totalAvailable') === -1
                && campos.indexOf('available') !== -1;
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
                unidad[U_TOT] += Number(usarAvailable ? item.available : item.totalAvailable) || 0;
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

            // Un día «parcial» solo trae las filas en negativo (el reporte de negativos
            // de esta misma herramienta). Sirve para la historia de negativos, pero no
            // para comparar movimientos del resto del inventario.
            const soloNegativos = unidades.length > 0 && unidades.every(u => u[U_FIS] < 0 || u[U_TOT] < 0);
            const parcial = parcialForzado === undefined ? soloNegativos : !!parcialForzado;

            return {
                fecha: fecha,
                guardado: new Date().toISOString(),
                filas: items.length,
                idioma: idioma || 'es',
                parcial: parcial,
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
        let cacheMatriz = { clave: '', valor: null };

        function claveCache(medida) {
            return medida + '|' + dias.map(d => d.fecha + ':' + d.guardado).join(',');
        }

        function construirMatriz(medida) {
            const clave = claveCache(medida);
            if (cacheMatriz.clave === clave && cacheMatriz.valor) return cacheMatriz.valor;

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
            const parciales = columnas.map(dia => !!dia.parcial);

            filas.forEach(fila => {
                const ultimo = total - 1;

                /* Dos lecturas del mismo dato:
                   - vNeg: para los negativos. Si una unidad no aparece, no está en
                     negativo (un día parcial trae justamente todos los negativos).
                   - vMov: para los movimientos. En un día parcial, lo que no aparece
                     es desconocido, así que no se compara ni se inventa un cero. */
                const vNeg = i => (fila.valores[i] === null ? 0 : fila.valores[i]);
                const vMov = i => {
                    if (fila.valores[i] !== null) return fila.valores[i];
                    return parciales[i] ? null : 0;
                };
                const v = vNeg;

                fila.actual = vNeg(ultimo);
                fila.actualConocido = vMov(ultimo) !== null;
                fila.presente = fila.valores[ultimo] !== null;

                const hoy = vMov(ultimo);
                const ayer = total > 1 ? vMov(ultimo - 1) : null;
                fila.delta = (hoy === null || ayer === null) ? null : hoy - ayer;

                let primero = null;
                let ultimoConocido = null;
                for (let i = 0; i < total; i++) {
                    const valor = vMov(i);
                    if (valor === null) continue;
                    if (primero === null) primero = valor;
                    ultimoConocido = valor;
                }
                fila.deltaTotal = (primero === null || ultimoConocido === null)
                    ? null : ultimoConocido - primero;

                let movido = false;
                let saltos = 0;
                for (let i = 1; i < total; i++) {
                    const a = vMov(i - 1);
                    const b = vMov(i);
                    if (a === null || b === null) continue;
                    if (a !== b) { movido = true; saltos++; }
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

                /* Historia del negativo: desde cuándo lo está, o cuándo dejó de estarlo.
                   Con esto se vigila el plazo (lo normal: no más de dos días hábiles). */
                fila.negDesde = '';
                fila.ultimoNegativo = '';
                fila.resueltoEn = '';
                fila.diasHabilesNeg = 0;

                if (fila.negHoy) {
                    let inicio = ultimo;
                    while (inicio > 0 && v(inicio - 1) < 0) inicio--;
                    fila.negDesde = columnas[inicio].fecha;
                    fila.diasHabilesNeg = diasHabilesEntre(fila.negDesde, columnas[ultimo].fecha);
                } else {
                    let ultimoNeg = -1;
                    for (let i = ultimo; i >= 0; i--) {
                        if (v(i) < 0) { ultimoNeg = i; break; }
                    }
                    if (ultimoNeg >= 0) {
                        let inicio = ultimoNeg;
                        while (inicio > 0 && v(inicio - 1) < 0) inicio--;
                        fila.negDesde = columnas[inicio].fecha;
                        fila.ultimoNegativo = columnas[ultimoNeg].fecha;
                        fila.resueltoEn = columnas[ultimoNeg + 1] ? columnas[ultimoNeg + 1].fecha : '';
                        fila.diasHabilesNeg = diasHabilesEntre(fila.negDesde, fila.ultimoNegativo);
                    }
                }
                fila.fueNegativo = fila.negHoy || fila.ultimoNegativo !== '';
                fila.apareció = total > 1 && fila.valores[ultimo] !== null && fila.valores[ultimo - 1] === null;
                fila.desapareció = total > 1 && fila.valores[ultimo] === null && fila.valores[ultimo - 1] !== null;
            });

            const matriz = { columnas: columnas, filas: filas };
            cacheMatriz = { clave: clave, valor: matriz };
            return matriz;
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

            // El total de stock solo se puede leer de un día completo: un día
            // parcial trae únicamente los negativos.
            const completos = columnas.filter(d => !d.parcial);
            const ultCompleto = completos.length ? completos[completos.length - 1] : null;
            const prevCompleto = completos.length > 1 ? completos[completos.length - 2] : null;

            return {
                dias: columnas.length,
                fecha: dia ? dia.fecha : '',
                guardado: dia ? dia.guardado : '',
                parcial: dia ? !!dia.parcial : false,
                parciales: columnas.filter(d => d.parcial).length,
                stock: ultCompleto ? totalDe(ultCompleto) : null,
                stockFecha: ultCompleto ? ultCompleto.fecha : '',
                stockPrevio: prevCompleto ? totalDe(prevCompleto) : null,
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

            const alAvanzar = (hechos, total) => {
                if (estado) estado.textContent = t('kx.loading.days', { n: hechos, total: total });
            };

            return InventorySystem.KardexStore.cargar(alAvanzar).then(resultado => {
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

            if (resultado.soloLocal > 0) {
                const chipLocal = el('span', 'kx-chip kx-chip-warn',
                    tn('kx.local.chip', resultado.soloLocal));
                estado.appendChild(chipLocal);

                const subir = el('button', 'kx-chip kx-chip-accion', t('kx.local.upload'));
                subir.type = 'button';
                subir.addEventListener('click', subirSoloLocales);
                estado.appendChild(subir);
            }

            if (resultado.aviso && resultado.aviso !== 'sin-clave') {
                const aviso = el('span', 'kx-chip kx-chip-warn',
                    t(resultado.aviso === 'incompleto' ? 'kx.source.partial' : 'kx.source.offline'));
                aviso.title = resultado.mensaje || '';
                estado.appendChild(aviso);
            }
        }

        /**
         * Subir al servidor los días que se guardaron antes de poner la clave.
         */
        function subirSoloLocales() {
            InventorySystem.Utils.showLoading(true);
            InventorySystem.KardexStore.subirPendientes(dias).then(resultado => {
                InventorySystem.Utils.showLoading(false);
                if (resultado.subidos > 0) {
                    InventorySystem.Utils.showSuccess(t('kx.local.done', { n: fmt(resultado.subidos) }));
                }
                if (resultado.fallidos > 0) {
                    InventorySystem.Utils.showError(t('kx.local.fail', { n: fmt(resultado.fallidos) }));
                }
                cargar();
            });
        }

        /* ===================== Captura ===================== */

        function textoDelPegado(evento) {
            if (!evento.clipboardData) return '';
            return evento.clipboardData.getData('text/plain') || '';
        }

        let parcialManual;   // undefined = automático; true/false = el usuario lo decidió
        let pegado = '';     // lo último que se pegó, todavía sin incluir

        /**
         * Recoger lo pegado sin procesarlo todavía.
         * Son dos pasos a propósito: primero «Incluir lo pegado», que lee y
         * enseña el resumen, y solo después «Guardar el día».
         */
        function recogerPegado(texto) {
            const limpio = String(texto || '').trim();
            if (limpio === '') {
                InventorySystem.Utils.showError(t('kx.paste.empty'), t('kx.paste.empty.detail'));
                return;
            }
            pegado = limpio;
            pendiente = null;
            pintarPendiente();
            pintarPegado();
        }

        function pintarPegado() {
            const aviso = $('kx-pegado');
            const boton = $('kx-incluir');
            if (!aviso) return;

            if (!pegado) {
                aviso.textContent = '';
                aviso.classList.add('hidden');
                if (boton) boton.disabled = true;
                return;
            }

            const lineas = pegado.split('\n').length;
            aviso.textContent = t('kx.paste.ready', { n: fmt(lineas) });
            aviso.classList.remove('hidden');
            if (boton) boton.disabled = false;
        }

        function incluirPegado() {
            if (!pegado) {
                InventorySystem.Utils.showError(t('kx.paste.nothing'), t('kx.paste.nothing.detail'));
                return;
            }
            procesarTexto(pegado);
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

            usarItems(lectura.items, lectura.language, t('kx.origin.paste'), lectura.campos);
        }

        function usarArchivoCargado() {
            const items = InventorySystem.Inventory.getInventoryData();
            if (!items || items.length === 0) {
                InventorySystem.Utils.showError(t('kx.use.none'), t('kx.use.none.detail'));
                return;
            }
            const fuente = InventorySystem.Inventory.getSourceInfo();
            usarItems(items, fuente ? fuente.language : 'es',
                t('kx.origin.file', { name: fuente ? fuente.fileName : '' }),
                fuente ? fuente.campos : null);
        }

        /* El ID de pallet se estropea al pasar por Excel de dos maneras:
           - 2,9E+10 en vez de 29002502916 (notación científica), o
           - 29000000000, ya redondeado, que parece bueno pero no lo es y
             fundiría en uno todos los pallets de un código.
           En los dos casos el número original se perdió y no hay vuelta atrás. */
        const PALLET_CIENTIFICO = /^\s*\d+(?:[.,]\d+)?\s*[eE]\s*\+?\s*\d+\s*$/;
        const PALLET_REDONDEADO = /^\d{9,}$/;

        function palletsRotos(items) {
            const cientificos = [];
            const redondeados = [];

            items.forEach(item => {
                const pallet = String(item.palletId || '').trim();
                if (!pallet) return;
                if (PALLET_CIENTIFICO.test(pallet)) {
                    cientificos.push(pallet);
                } else if (PALLET_REDONDEADO.test(pallet) && /0{5,}$/.test(pallet)) {
                    redondeados.push(pallet);
                }
            });

            /* Cuando Excel estropea la columna los estropea todos, no uno suelto.
               La notación científica no se le ocurre a nadie, así que con una
               basta; el redondeo, en cambio, puede coincidir con un pallet real
               acabado en ceros, así que hace falta que sean unos cuantos y una
               parte apreciable de los que traen pallet. */
            const conPallet = items.filter(i => String(i.palletId || '').trim() !== '').length;
            const proporcion = conPallet ? redondeados.length / conPallet : 0;
            const redondeoReal = redondeados.length >= 10 && proporcion >= 0.05;

            return {
                cientificos: cientificos.length,
                redondeados: redondeoReal ? redondeados.length : 0,
                rotos: cientificos.length + (redondeoReal ? redondeados.length : 0),
                ejemplo: cientificos[0] || (redondeoReal ? redondeados[0] : ''),
                distintos: new Set(redondeados).size,
                sospechosos: redondeados.length
            };
        }

        function usarItems(items, idioma, nota, campos) {
            const roto = palletsRotos(items);
            if (roto.rotos > 0) {
                const redondeado = roto.redondeados > roto.cientificos;
                InventorySystem.Utils.showError(
                    t(redondeado ? 'kx.pallet.rounded' : 'kx.pallet.broken', {
                        n: fmt(roto.rotos),
                        distintos: fmt(roto.distintos)
                    }),
                    t(redondeado ? 'kx.pallet.rounded.detail' : 'kx.pallet.broken.detail',
                        { ejemplo: roto.ejemplo })
                );
                return;
            }

            const campoFecha = $('kx-fecha');
            const fecha = campoFecha && campoFecha.value ? campoFecha.value : hoyISO();
            parcialManual = undefined;   // cada pegado se evalúa de nuevo
            pendiente = prepararDia(items, fecha, idioma, nota, campos, undefined);
            pendiente.campos = campos || [];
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

            const etiqueta = el('label', 'kx-check kx-check-inline');
            const casilla = el('input');
            casilla.type = 'checkbox';
            casilla.checked = !!pendiente.parcial;
            casilla.addEventListener('change', () => {
                parcialManual = casilla.checked;
                pendiente.parcial = casilla.checked;
                pintarPendiente();
            });
            etiqueta.appendChild(casilla);
            etiqueta.appendChild(el('span', '', t('kx.partial.check')));
            caja.appendChild(etiqueta);

            if (pendiente.parcial) {
                caja.appendChild(el('p', 'kx-prev-partial', t('kx.partial.note')));
            }

            const yaExiste = dias.some(d => d.fecha === pendiente.fecha);
            if (yaExiste) {
                caja.appendChild(el('p', 'kx-prev-warn', t('kx.prev.exists', { date: fechaCorta(pendiente.fecha) })));
            }
        }

        function limpiarPendiente() {
            pendiente = null;
            pegado = '';
            const zona = $('kx-paste');
            if (zona) zona.value = '';
            pintarPendiente();
            pintarPegado();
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

            const esHoy = pendiente.fecha === hoyISO();
            confirmar({
                titulo: reemplaza
                    ? t(esHoy ? 'kx.confirm.titleToday' : 'kx.confirm.titleReplace')
                    : t('kx.confirm.title'),
                subtitulo: fechaLarga(pendiente.fecha),
                lineas: lineas,
                casilla: t('kx.confirm.check'),
                aceptar: reemplaza
                    ? t(esHoy ? 'kx.confirm.okToday' : 'kx.confirm.okReplace')
                    : t('kx.confirm.ok'),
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
                            if (resultado.aviso === 'demasiado-grande') {
                                detalle.push(t('kx.saved.tooBig', { mb: resultado.megas }));
                            } else if (resultado.aviso === 'sin-clave') {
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
            pintarNegativos(matriz);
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

                if (dia.soloLocal) {
                    tarjeta.classList.add('is-local');
                    cabecera.insertBefore(el('span', 'kx-tag kx-tag-parcial', t('kx.day.localShort')), quitar);
                }

                if (dia.parcial) {
                    tarjeta.classList.add('is-parcial');
                    tarjeta.appendChild(el('div', 'kx-day-main', fmt(negativos || 0)));
                    tarjeta.appendChild(el('div', 'kx-day-tag', t('kx.day.partial')));
                } else {
                    tarjeta.appendChild(el('div', 'kx-day-main', fmt(stock || 0)));
                }
                tarjeta.appendChild(el('div', 'kx-day-sub', t('kx.days.rows', { n: fmt(dia.filas) })));
                if (!dia.parcial) {
                    const neg = el('div', 'kx-day-neg', t('kx.days.neg', { n: fmt(negativos || 0) }));
                    if ((negativos || 0) > 0) neg.classList.add('is-neg');
                    tarjeta.appendChild(neg);
                }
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

            if (resumen.stock === null) {
                zona.appendChild(tarjeta(t('kx.card.stock'), '—', t('kx.card.noFull')));
            } else {
                const variacion = resumen.stockPrevio === null ? null : resumen.stock - resumen.stockPrevio;
                let detalle = variacion === null
                    ? t('kx.card.firstDay')
                    : t('kx.card.vsPrev', { v: conSigno(variacion) });
                if (resumen.stockFecha && resumen.stockFecha !== resumen.fecha) {
                    detalle = t('kx.card.lastFull', { date: fechaCorta(resumen.stockFecha) });
                }
                zona.appendChild(tarjeta(t('kx.card.stock'), fmt(resumen.stock), detalle));
            }

            zona.appendChild(tarjeta(
                t('kx.card.negatives'),
                fmt(resumen.negativos),
                t('kx.card.negUnits', { n: fmt(Math.abs(resumen.unidadesNeg)) }),
                resumen.negativos > 0 ? 'is-neg' : ''
            ));

            const tarde = fueraDePlazo(matriz).length;
            zona.appendChild(tarjeta(
                t('kx.card.late'),
                fmt(tarde),
                t('kx.card.late.detail', { n: vistaNeg.umbral }),
                tarde > 0 ? 'is-alerta' : 'is-ok'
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
            const serieStock = matriz.columnas.map(d => d.parcial
                ? null
                : (vista.medida === 'total' ? d.resumen.totalDisp : d.resumen.fisico));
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
                    copia.sort((a, b) =>
                        Math.abs(b.delta || 0) - Math.abs(a.delta || 0) || a.actual - b.actual);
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
            const celdaEstado = el('th', '', t('kx.col.state'));
            celdaEstado.scope = 'col';
            cabecera.appendChild(celdaEstado);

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

                fila.valores.forEach((valor, indice) => {
                    const esParcial = matriz.columnas[indice] && matriz.columnas[indice].parcial;
                    let texto = fmt(valor);
                    if (valor === null) texto = esParcial ? '·' : '—';
                    const celda = el('td', 'num', texto);
                    if (valor !== null && valor < 0) celda.classList.add('is-neg');
                    if (valor === null) {
                        celda.classList.add('kx-muted');
                        celda.title = t(esParcial ? 'kx.cell.unknown' : 'kx.cell.absent');
                    }
                    tr.appendChild(celda);
                });

                const estado = el('td');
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
                celda.colSpan = 5 + matriz.columnas.length;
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
                const ausente = dia.parcial ? '·' : '—';
                const etiquetaDia = el('td', '', fechaCorta(dia.fecha));
                if (dia.parcial) {
                    etiquetaDia.appendChild(el('span', 'kx-tag kx-tag-parcial', t('kx.day.partialShort')));
                }
                tr.appendChild(etiquetaDia);
                tr.appendChild(el('td', 'num', unidad ? fmt(unidad[U_FIS]) : ausente));
                tr.appendChild(el('td', 'num', unidad ? fmt(unidad[U_TOT]) : ausente));
                tr.appendChild(el('td', 'num', unidad ? fmt(unidad[U_PED]) : ausente));
                const conocido = fila.valores[indice] !== null || !dia.parcial;
                const actual = conocido ? (fila.valores[indice] === null ? 0 : fila.valores[indice]) : null;
                tr.appendChild(el('td', 'num',
                    (previo === null || actual === null) ? '—' : conSigno(actual - previo)));
                if (actual !== null) previo = actual;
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

        /* ===================== Negativos: control y plazo ===================== */

        /**
         * Unidades que están o estuvieron en negativo, según los filtros del bloque.
         * «Activos» deja fuera a los que ya dejaron de estar en negativo.
         */
        function filasNegativos(matriz) {
            const texto = InventorySystem.Utils.normalizeText(vistaNeg.busqueda);

            return matriz.filas.filter(fila => {
                if (!fila.fueNegativo) return false;
                if (vistaNeg.estado === 'activos' && !fila.negHoy) return false;
                if (vistaNeg.estado === 'resueltos' && fila.negHoy) return false;
                if (vistaNeg.soloAlerta && !(fila.negHoy && fila.diasHabilesNeg > vistaNeg.umbral)) return false;
                if (vistaNeg.almacen && fila.almacen !== vistaNeg.almacen) return false;
                if (texto) {
                    const campos = InventorySystem.Utils.normalizeText(
                        fila.codigo + ' ' + fila.nombre + ' ' + fila.pallet + ' ' + fila.almacen);
                    if (campos.indexOf(texto) === -1) return false;
                }
                return true;
            }).sort((a, b) =>
                (b.negHoy ? 1 : 0) - (a.negHoy ? 1 : 0) ||
                b.diasHabilesNeg - a.diasHabilesNeg ||
                a.actual - b.actual);
        }

        function fueraDePlazo(matriz) {
            return matriz.filas.filter(f => f.negHoy && f.diasHabilesNeg > vistaNeg.umbral);
        }

        function pintarNegativos(matriz) {
            const tabla = $('kx-neg-table');
            if (!tabla) return;

            const selAlmacen = $('kx-neg-almacen');
            if (selAlmacen && selAlmacen.options.length <= 1) {
                const dia = matriz.columnas[matriz.columnas.length - 1];
                (dia && dia.resumen.almacenes ? dia.resumen.almacenes : []).forEach(almacen => {
                    const opcion = el('option', '', almacen);
                    opcion.value = almacen;
                    selAlmacen.appendChild(opcion);
                });
                selAlmacen.value = vistaNeg.almacen;
            }

            const todas = filasNegativos(matriz);
            const paginas = Math.max(1, Math.ceil(todas.length / FILAS_POR_PAGINA));
            if (vistaNeg.pagina > paginas) vistaNeg.pagina = paginas;
            const desde = (vistaNeg.pagina - 1) * FILAS_POR_PAGINA;
            const visibles = todas.slice(desde, desde + FILAS_POR_PAGINA);

            // Mapa de calor: la celda más negativa de la vista marca la intensidad
            let masNegativo = 0;
            visibles.forEach(fila => {
                fila.valores.forEach(valor => {
                    if (valor !== null && valor < 0 && Math.abs(valor) > masNegativo) masNegativo = Math.abs(valor);
                });
            });

            const cabecera = tabla.querySelector('thead tr');
            cabecera.textContent = '';
            [t('kx.col.code'), t('kx.col.name'), t('kx.col.warehouse'), t('kx.col.pallet')]
                .forEach(titulo => {
                    const celda = el('th', '', titulo);
                    celda.scope = 'col';
                    cabecera.appendChild(celda);
                });
            matriz.columnas.forEach(dia => {
                const celda = el('th', 'num', fechaCorta(dia.fecha));
                celda.scope = 'col';
                celda.title = fechaLarga(dia.fecha) + (dia.parcial ? ' · ' + t('kx.day.partial') : '');
                cabecera.appendChild(celda);
            });
            [t('kx.neg.since'), t('kx.neg.workdays'), t('kx.col.state')].forEach((titulo, indice) => {
                const celda = el('th', indice < 2 ? 'num' : '', titulo);
                celda.scope = 'col';
                cabecera.appendChild(celda);
            });

            const cuerpo = tabla.querySelector('tbody');
            cuerpo.textContent = '';

            visibles.forEach(fila => {
                const tr = el('tr');
                const alerta = fila.negHoy && fila.diasHabilesNeg > vistaNeg.umbral;
                if (alerta) tr.classList.add('kx-row-alerta');
                else if (fila.negHoy) tr.classList.add('kx-row-neg');

                tr.appendChild(el('td', '', fila.codigo));
                tr.appendChild(el('td', '', fila.nombre || '—'));
                tr.appendChild(el('td', '', fila.almacen || '—'));
                tr.appendChild(el('td', '', fila.pallet || t('kx.row.noPallet')));

                // Una columna por día, en rojo según lo negativo que esté
                fila.valores.forEach((valor, indice) => {
                    const celda = el('td', 'num');
                    if (valor === null || valor === undefined) {
                        if (vistaNeg.ceros) {
                            celda.textContent = '0';
                            celda.classList.add('kx-muted');
                        } else {
                            celda.textContent = '';
                        }
                        const esParcial = matriz.columnas[indice] && matriz.columnas[indice].parcial;
                        celda.title = t(esParcial ? 'kx.cell.unknown' : 'kx.cell.absent');
                    } else {
                        celda.textContent = fmt(valor);
                        if (valor < 0) {
                            const intensidad = masNegativo ? Math.abs(valor) / masNegativo : 0;
                            celda.style.backgroundColor = 'rgba(196, 40, 28, ' + (0.12 + 0.55 * intensidad).toFixed(2) + ')';
                            celda.classList.add('kx-celda-neg');
                        }
                    }
                    tr.appendChild(celda);
                });

                tr.appendChild(el('td', 'num', fila.negDesde ? fechaCorta(fila.negDesde) : '—'));

                const dias = el('td', 'num', fmt(fila.diasHabilesNeg));
                if (alerta) dias.classList.add('is-neg');
                tr.appendChild(dias);

                const estado = el('td');
                if (alerta) {
                    const etiqueta = el('span', 'kx-tag kx-tag-alerta', t('kx.neg.lateShort'));
                    etiqueta.title = t('kx.neg.late', { n: vistaNeg.umbral });
                    estado.appendChild(etiqueta);
                } else if (fila.negHoy) {
                    estado.appendChild(el('span', 'kx-tag kx-tag-neg',
                        fila.nuevoNeg ? t('kx.tag.newNeg') : t('kx.neg.inTime')));
                } else {
                    estado.appendChild(el('span', 'kx-tag kx-tag-ok', fila.resueltoEn
                        ? t('kx.neg.solvedOn', { date: fechaCorta(fila.resueltoEn) })
                        : t('kx.tag.solved')));
                }
                tr.appendChild(estado);

                tr.addEventListener('click', () => verDetalle(fila, matriz.columnas));
                cuerpo.appendChild(tr);
            });

            if (visibles.length === 0) {
                const tr = el('tr');
                const celda = el('td', 'kx-muted', t(vistaNeg.estado === 'activos'
                    ? 'kx.neg.none' : 'kx.table.empty'));
                celda.colSpan = 7 + matriz.columnas.length;
                tr.appendChild(celda);
                cuerpo.appendChild(tr);
            }

            const cuenta = $('kx-neg-count');
            if (cuenta) {
                const activos = matriz.filas.filter(f => f.negHoy).length;
                cuenta.textContent = t('kx.neg.count', { n: fmt(todas.length), activos: fmt(activos) });
            }

            pintarCifrasNegativos(todas, matriz.columnas);

            const zona = $('kx-neg-pagination');
            if (zona) {
                zona.textContent = '';
                if (paginas > 1) {
                    const boton = (texto, destino, activo, desactivado) => {
                        const b = el('button', 'kx-page' + (activo ? ' is-active' : ''), texto);
                        b.type = 'button';
                        b.disabled = !!desactivado;
                        b.addEventListener('click', () => { vistaNeg.pagina = destino; render(); });
                        return b;
                    };
                    zona.appendChild(boton('‹', vistaNeg.pagina - 1, false, vistaNeg.pagina === 1));
                    const ini = Math.max(1, vistaNeg.pagina - 2);
                    const fin = Math.min(paginas, ini + 4);
                    for (let i = ini; i <= fin; i++) zona.appendChild(boton(String(i), i, i === vistaNeg.pagina));
                    zona.appendChild(boton('›', vistaNeg.pagina + 1, false, vistaNeg.pagina === paginas));
                }
            }
        }

        /**
         * Cifras de lo que se está viendo: cuánto falta en total, cuántos
         * pallets y cuánto cae de media en cada celda en negativo.
         */
        function pintarCifrasNegativos(filas, columnas) {
            const zona = $('kx-neg-stats');
            if (!zona) return;
            zona.textContent = '';

            // Nada se suma entre días: el faltante es el del último día, y el
            // resto son cuentas (cuántos pallets, cuántos días en negativo).
            const ultimo = columnas.length - 1;
            const fechaUltimo = ultimo >= 0 ? columnas[ultimo].fecha : '';

            let faltanteUltimo = 0;
            let negativosUltimo = 0;
            let celdasNeg = 0;
            let rachaMayor = 0;

            filas.forEach(fila => {
                const valor = fila.valores[ultimo];
                if (valor !== null && valor !== undefined && valor < 0) {
                    faltanteUltimo += valor;
                    negativosUltimo++;
                }
                fila.valores.forEach(v => { if (v !== null && v < 0) celdasNeg++; });
                if (fila.negHoy && fila.diasHabilesNeg > rachaMayor) rachaMayor = fila.diasHabilesNeg;
            });

            const pallets = new Set(filas.filter(f => f.pallet).map(f => f.pallet)).size;

            [
                [t('kx.stats.lastDay', { date: fechaUltimo ? fechaCorta(fechaUltimo) : '—' }),
                 fmt(faltanteUltimo), t('kx.stats.lastDay.help')],
                [t('kx.stats.negNow'), fmt(negativosUltimo), t('kx.stats.negNow.help')],
                [t('kx.stats.pallets'), fmt(pallets), t('kx.stats.pallets.help')],
                [t('kx.stats.cells'), fmt(celdasNeg), t('kx.stats.cells.help')],
                [t('kx.stats.streak'), fmt(rachaMayor), t('kx.stats.streak.help')]
            ].forEach(dato => {
                const caja = el('div', 'kx-stat');
                caja.appendChild(el('span', 'kx-stat-label', dato[0]));
                caja.appendChild(el('span', 'kx-stat-value', dato[1]));
                caja.title = dato[2];
                zona.appendChild(caja);
            });
        }

        /* ===================== Exportar ===================== */

        function exportarCSV() {
            const matriz = construirMatriz(vista.medida);
            const filas = ordenarFilas(filtrar(matriz.filas));
            const sep = InventorySystem.I18n.getLang() === 'en' ? ',' : ';';

            const cabecera = [t('kx.col.code'), t('kx.col.name'), t('kx.col.warehouse'), t('kx.col.pallet')]
                .concat(matriz.columnas.map(d => d.fecha))
                .concat([t('kx.col.negDays')]);

            const escapar = valor => {
                const texto = String(valor === null || valor === undefined ? '' : valor);
                return /["\n;,]/.test(texto) ? '"' + texto.replace(/"/g, '""') + '"' : texto;
            };

            const lineas = [cabecera.map(escapar).join(sep)];
            filas.forEach(fila => {
                const celdas = [fila.codigo, fila.nombre, fila.almacen, fila.pallet]
                    .concat(fila.valores.map(v => (v === null ? '' : v)))
                    .concat([fila.diasNeg]);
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

        function exportarNegativosCSV() {
            const matriz = construirMatriz(vista.medida);
            const filas = filasNegativos(matriz);
            const sep = InventorySystem.I18n.getLang() === 'en' ? ',' : ';';

            const cabecera = [t('kx.col.code'), t('kx.col.name'), t('kx.col.warehouse'), t('kx.col.pallet')]
                .concat(matriz.columnas.map(d => d.fecha))
                .concat([t('kx.neg.since'), t('kx.neg.workdays'), t('kx.neg.now'),
                    t('kx.neg.solvedOnCol'), t('kx.col.state')]);
            const escapar = valor => {
                const texto = String(valor === null || valor === undefined ? '' : valor);
                return /["\n;,]/.test(texto) ? '"' + texto.replace(/"/g, '""') + '"' : texto;
            };
            const estadoDe = fila => {
                if (fila.negHoy) {
                    return fila.diasHabilesNeg > vistaNeg.umbral
                        ? t('kx.neg.late', { n: vistaNeg.umbral })
                        : t('kx.neg.inTime');
                }
                return t('kx.tag.solved');
            };

            const lineas = [cabecera.map(escapar).join(sep)];
            filas.forEach(fila => {
                lineas.push([fila.codigo, fila.nombre, fila.almacen, fila.pallet]
                    .concat(fila.valores.map(v => (v === null ? (vistaNeg.ceros ? 0 : '') : v)))
                    .concat([fila.negDesde, fila.diasHabilesNeg, fila.actual,
                        fila.resueltoEn, estadoDe(fila)])
                    .map(escapar).join(sep));
            });

            const blob = new Blob(['\ufeff' + lineas.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
            const enlace = document.createElement('a');
            enlace.href = URL.createObjectURL(blob);
            enlace.download = 'negativos-' + (matriz.columnas.length
                ? matriz.columnas[matriz.columnas.length - 1].fecha : hoyISO()) + '.csv';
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
                    recogerPegado(textoDelPegado(evento));
                });
                zona.addEventListener('drop', evento => evento.preventDefault());
            }

            // Pegar en cualquier punto del panel, no solo dentro del cuadro
            document.addEventListener('paste', evento => {
                if (!document.body.classList.contains('view-kardex')) return;
                const destino = evento.target;
                if (destino && destino !== zona && /^(INPUT|TEXTAREA)$/.test(destino.tagName)) return;
                evento.preventDefault();
                recogerPegado(textoDelPegado(evento));
            });

            const incluir = $('kx-incluir');
            if (incluir) incluir.addEventListener('click', incluirPegado);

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

            const negEstado = $('kx-neg-estado');
            if (negEstado) negEstado.addEventListener('change', () => {
                vistaNeg.estado = negEstado.value;
                vistaNeg.pagina = 1;
                render();
            });
            const negAlerta = $('kx-neg-alerta');
            if (negAlerta) negAlerta.addEventListener('change', () => {
                vistaNeg.soloAlerta = negAlerta.checked;
                vistaNeg.pagina = 1;
                render();
            });
            const negUmbral = $('kx-neg-umbral');
            if (negUmbral) negUmbral.addEventListener('change', () => {
                vistaNeg.umbral = parseInt(negUmbral.value, 10) || 2;
                vistaNeg.pagina = 1;
                render();
            });
            const negAlmacen = $('kx-neg-almacen');
            if (negAlmacen) negAlmacen.addEventListener('change', () => {
                vistaNeg.almacen = negAlmacen.value;
                vistaNeg.pagina = 1;
                render();
            });
            const negBuscar = $('kx-neg-buscar');
            if (negBuscar) {
                negBuscar.addEventListener('input', InventorySystem.Utils.debounce(() => {
                    vistaNeg.busqueda = negBuscar.value;
                    vistaNeg.pagina = 1;
                    render();
                }, 250));
            }
            const negCeros = $('kx-neg-ceros');
            if (negCeros) negCeros.addEventListener('change', () => {
                vistaNeg.ceros = negCeros.checked;
                render();
            });
            const negExport = $('kx-neg-export');
            if (negExport) negExport.addEventListener('click', exportarNegativosCSV);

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

            pintarPegado();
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
