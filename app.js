/* =====================================================
   MiTienda · cliente
   Tienda + «Mis pedidos» + «Repetir pedido» + valoraciones
   Todos los datos salen de Supabase (fetch a su API REST)
   La URL y la clave están en config.js
   ===================================================== */

/* =====================================================
   1. CAPA DE DATOS (API de Supabase)
   ===================================================== */

/**
 * Llama a la API REST de Supabase. Si algo falla, lanza un Error con:
 *   - error.sinConexion = true   → el fetch ni siquiera llegó al servidor
 *   - error.estado = 401, 403…   → el servidor respondió con un error HTTP
 */
async function api(ruta, { metodo = 'GET', cuerpo, prefer } = {}) {
  const cabeceras = { apikey: SUPABASE_KEY };
  if (cuerpo !== undefined) cabeceras['Content-Type'] = 'application/json';
  if (prefer) cabeceras.Prefer = prefer;

  let respuesta;
  try {
    respuesta = await fetch(`${SUPABASE_URL}/rest/v1/${ruta}`, {
      method: metodo,
      headers: cabeceras,
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
    });
  } catch (e) {
    const error = new Error('Sin conexión');
    error.sinConexion = true;
    throw error;
  }

  if (!respuesta.ok) {
    const error = new Error(`HTTP ${respuesta.status}`);
    error.estado = respuesta.status;
    throw error;
  }

  // POST, PATCH y DELETE suelen responder sin cuerpo: no hay nada que convertir
  const texto = await respuesta.text();
  if (texto === '') return null;

  try {
    return JSON.parse(texto);
  } catch (e) {
    const error = new Error('Respuesta no válida');
    error.estado = respuesta.status;
    throw error;
  }
}

const carritosPorCliente = new Map(); // clienteId -> id del carrito activo en la base de datos

const datos = {
  /* ---------- Lectura ---------- */

  async catalogo() {
    const [categorias, productos] = await Promise.all([
      api('categorias?select=id,nombre&order=id'),
      api('productos?select=id,nombre,descripcion,precio,stock,categoria_id&order=id'),
    ]);
    return { categorias, productos };
  },

  async clientes() {
    return await api('clientes?select=id,nombre&order=id');
  },

  // Media y número de valoraciones de cada producto (vista resumen_valoraciones)
  async resumenValoraciones() {
    const filas = await api('resumen_valoraciones?select=producto_id,media,total');
    return new Map(filas.map((f) => [f.producto_id, { media: Number(f.media), total: Number(f.total) }]));
  },

  // Las notas que ha puesto este cliente
  async misValoraciones(clienteId) {
    const filas = await api(`valoraciones?select=producto_id,estrellas&cliente_id=eq.${clienteId}`);
    return new Map(filas.map((f) => [f.producto_id, f.estrellas]));
  },

  // Pedidos del cliente, el más reciente primero, con sus líneas y el nombre de cada producto
  async pedidos(clienteId) {
    const filas = await api(
      'pedidos?select=id,fecha,pedido_productos(producto_id,cantidad,precio_unitario,productos(nombre))' +
        `&cliente_id=eq.${clienteId}&order=fecha.desc,id.desc`
    );
    return filas.map((p) => ({
      id: p.id,
      fecha: p.fecha,
      lineas: p.pedido_productos
        .map((l) => ({
          producto_id: l.producto_id,
          cantidad: l.cantidad,
          precio: Number(l.precio_unitario),
          nombre: l.productos ? l.productos.nombre : `Producto n.º ${l.producto_id}`,
        }))
        .sort((a, b) => a.producto_id - b.producto_id),
    }));
  },

  // Stock actual (se vuelve a pedir al repetir un pedido, por si ha cambiado)
  async stockActual(ids) {
    const filas = await api(`productos?select=id,stock&id=in.(${ids.join(',')})`);
    return new Map(filas.map((f) => [f.id, f.stock]));
  },

  async cargarCarrito(clienteId) {
    // Un solo fetch: el carrito activo del cliente con sus líneas (relación carrito_productos)
    const filas = await api(
      `carritos?select=id,carrito_productos(producto_id,cantidad)` +
        `&cliente_id=eq.${clienteId}&estado=eq.activo&order=id.desc&limit=1`
    );
    if (!filas.length) {
      carritosPorCliente.delete(clienteId);
      return [];
    }
    carritosPorCliente.set(clienteId, filas[0].id);
    return filas[0].carrito_productos.map((l) => ({ producto_id: l.producto_id, cantidad: l.cantidad }));
  },

  /* ---------- Escritura ---------- */

  // Devuelve el carrito activo del cliente; si no tiene, lo crea
  async asegurarCarrito(clienteId) {
    let carritoId = carritosPorCliente.get(clienteId);
    if (!carritoId) {
      const nuevo = await api('carritos', {
        metodo: 'POST',
        cuerpo: { cliente_id: clienteId, estado: 'activo' },
        prefer: 'return=representation',
      });
      carritoId = nuevo[0].id;
      carritosPorCliente.set(clienteId, carritoId);
    }
    return carritoId;
  },

  async fijarCantidad(clienteId, productoId, cantidad) {
    if (cantidad <= 0) {
      const carritoId = carritosPorCliente.get(clienteId);
      if (!carritoId) return; // no hay carrito y no hay nada que quitar
      await api(`carrito_productos?carrito_id=eq.${carritoId}&producto_id=eq.${productoId}`, { metodo: 'DELETE' });
      return;
    }
    await datos.anadirLineas(clienteId, [{ producto_id: productoId, cantidad }]);
  },

  // Guarda varias líneas de golpe: inserta la que no existe y actualiza la cantidad de la que sí
  async anadirLineas(clienteId, lineas) {
    const carritoId = await datos.asegurarCarrito(clienteId);
    await api('carrito_productos?on_conflict=carrito_id,producto_id', {
      metodo: 'POST',
      cuerpo: lineas.map((l) => ({ carrito_id: carritoId, producto_id: l.producto_id, cantidad: l.cantidad })),
      prefer: 'resolution=merge-duplicates',
    });
  },

  // Comprar: la función realizar_pedido (cambios.sql) crea el pedido, copia las líneas
  // con su precio y cierra el carrito, todo o nada. Devuelve el id del pedido.
  async comprar(clienteId) {
    const pedidoId = await api('rpc/realizar_pedido', { metodo: 'POST', cuerpo: { p_cliente_id: clienteId } });
    carritosPorCliente.delete(clienteId); // el siguiente «Añadir» crea un carrito nuevo
    return pedidoId;
  },

  // Poner o cambiar la nota: una sola fila por (cliente, producto)
  async valorar(clienteId, productoId, estrellas) {
    await api('valoraciones?on_conflict=cliente_id,producto_id', {
      metodo: 'POST',
      cuerpo: { cliente_id: clienteId, producto_id: productoId, estrellas },
      prefer: 'resolution=merge-duplicates',
    });
  },

  /* ---------- Mensajes de error ---------- */

  mensajeError(error, quien) {
    if (error && error.sinConexion) return 'No hay conexión.';
    if (error && error.estado === 401) return 'No se ha podido conectar con la tienda (401).';
    const mensajes = {
      catalogo: 'No se ha podido cargar el catálogo',
      clientes: 'No se han podido cargar los clientes',
      carrito: 'No se ha podido cargar el carrito',
      guardar: 'No se ha podido guardar el carrito',
      pedidos: 'No se han podido cargar los pedidos',
      valoraciones: 'No se han podido cargar las valoraciones',
      valorar: 'No se ha podido guardar tu valoración',
      comprar: 'No se ha podido realizar la compra',
      repetir: 'No se ha podido repetir el pedido',
    };
    const codigo = error && error.estado ? ` (${error.estado})` : '';
    return `${mensajes[quien]}${codigo}.`;
  },
};

/* =====================================================
   2. INTERFAZ
   ===================================================== */

const eur = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });
const decimal1 = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fechaHora = new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeStyle: 'short' });
const $ = (id) => document.getElementById(id);
const esc = (t) =>
  String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const normalizarBusqueda = (texto) =>
  String(texto ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
const centimos = (euros) => Math.round(euros * 100); // evita errores de decimales al sumar

const estado = {
  categorias: [],
  productos: [],
  clientes: [],
  clienteId: null,
  lineas: [],              // carrito: [{ producto_id, cantidad }]
  categoriaActiva: null,   // null = Todos
  busqueda: '',
  vista: 'tienda',         // 'tienda' | 'pedidos'
  pedidos: [],
  pedidosOk: false,        // false si no se pudieron cargar (no es lo mismo que «sin pedidos»)
  resumen: new Map(),      // producto_id -> { media, total }
  resumenOk: false,
  misNotas: new Map(),     // producto_id -> estrellas (las de este cliente)
  misNotasOk: false,
  ocupado: false,
  token: 0,
};

/* ---------- Avisos ---------- */

function mostrarAviso(texto, tipo = 'danger', milisegundos = 0) {
  const contenedor = $('avisos');
  const repetido = [...contenedor.children].some((a) => a.textContent === texto);
  if (repetido) return;
  const aviso = document.createElement('div');
  aviso.className = `alert alert-${tipo} py-2 mb-2`;
  aviso.setAttribute('role', 'alert');
  aviso.textContent = texto;
  contenedor.appendChild(aviso);
  if (milisegundos) setTimeout(() => aviso.remove(), milisegundos);
}

function limpiarAvisos() {
  $('avisos').innerHTML = '';
}

// Quita los avisos pasajeros (verdes y amarillos); los errores rojos se quedan hasta recargar
function limpiarAvisosPasajeros() {
  document.querySelectorAll('#avisos .alert-success, #avisos .alert-warning').forEach((a) => a.remove());
}

function abrirCarrito() {
  const overlay = $('cart-overlay');
  overlay.hidden = false;
  document.body.classList.add('drawer-open');
  $('boton-carrito').setAttribute('aria-expanded', 'true');
  $('carrito').querySelector('[data-carrito-cerrar]').focus();
}

function cerrarCarrito(devolverFoco = false) {
  const overlay = $('cart-overlay');
  if (overlay.hidden) return;
  overlay.hidden = true;
  document.body.classList.remove('drawer-open');
  $('boton-carrito').setAttribute('aria-expanded', 'false');
  if (devolverFoco) $('boton-carrito').focus();
}

function mostrarConfirmacionPedido(pedidoId) {
  $('pedido-confirmado-id').textContent =
    pedidoId === null || pedidoId === undefined ? '' : `Referencia de pedido: #${pedidoId}`;
  $('confirmacion-pedido').showModal();
}

function mostrarAvisoStock(producto) {
  const mensaje =
    producto.stock <= 0
      ? `${producto.nombre} está agotado. No queda stock disponible.`
      : `Has añadido ${producto.stock === 1 ? 'la única unidad disponible' : `las ${producto.stock} unidades disponibles`} de ${producto.nombre}. Ya no queda más stock disponible.`;
  $('aviso-stock-mensaje').textContent = mensaje;
  $('aviso-stock').showModal();
}

/* ---------- Pintar ---------- */

// Productos que este cliente ha comprado alguna vez (los únicos que puede valorar)
function productosComprados() {
  return new Set(estado.pedidos.flatMap((p) => p.lineas.map((l) => l.producto_id)));
}

function pintarCategorias() {
  const botones = [{ id: null, nombre: 'Todos' }, ...estado.categorias];
  $('categorias').innerHTML = botones
    .map((c) => {
      const activa = c.id === estado.categoriaActiva;
      return `<button type="button" class="category-pill ${activa ? 'is-active' : ''}"
                data-categoria="${c.id ?? ''}" aria-pressed="${activa}">${esc(c.nombre)}</button>`;
    })
    .join('');
}

function htmlValoracion(productoId) {
  if (!estado.resumenOk) return '<span class="text-muted">Valoraciones no disponibles</span>';
  const v = estado.resumen.get(productoId);
  if (!v) return '<span class="text-muted">Sin valoraciones</span>';
  return `<span class="media">★ ${decimal1.format(v.media)} (${v.total})</span>`;
}

function htmlMiNota(producto) {
  const nota = estado.misNotas.get(producto.id) || 0;
  const estrellas = [1, 2, 3, 4, 5]
    .map(
      (n) => `<button type="button" class="estrella ${n <= nota ? 'on' : ''}" data-valorar="${producto.id}"
                data-estrellas="${n}" aria-pressed="${n === nota}"
                aria-label="${n} ${n === 1 ? 'estrella' : 'estrellas'} para ${esc(producto.nombre)}">★</button>`
    )
    .join('');
  return `<div class="tu-nota" role="group" aria-label="Tu nota para ${esc(producto.nombre)}">
            <span>Tu nota:</span>${estrellas}
          </div>`;
}

function rutaImagenProducto(producto) {
          const nombre = producto.nombre.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
          const imagenes = {
            'raton inalambrico': 'raton.jpg',
            'teclado mecanico': 'teclado.jpg',
            'monitor 24 pulgadas': 'monitor.jpg',
            'webcam full hd': 'webcam.jpg',
            'disco ssd 1 tb': 'ssd.jpg',
            'memoria usb 64 gb': 'usb.png',
            'disco externo 2 tb': 'disco-externo.jpg',
            'auriculares con micro': 'auriculares.jpg',
            'altavoces 2.0': 'altavoces.jpg',
            'microfono usb': 'microfono.jpg',
            'alfombrilla xl': 'alfombrilla.jpg',
            'soporte para portatil': 'soporte-portatil.jpg',
          };
          return `imagenes/${imagenes[nombre] || 'componente.jpg'}`;
}

function pintarProductos() {
  const termino = normalizarBusqueda(estado.busqueda);
  const visibles = estado.productos.filter(
    (p) =>
      (estado.categoriaActiva === null || p.categoria_id === estado.categoriaActiva) &&
      (!termino || normalizarBusqueda(`${p.nombre} ${p.descripcion}`).includes(termino))
  );
  if (!visibles.length) {
    $('productos').innerHTML = termino
      ? '<p class="empty-products">No encontramos productos con esa búsqueda.</p>'
      : '<p class="empty-products">No hay productos en esta categoría.</p>';
    return;
  }
  const comprados = productosComprados();
  // Solo se puede valorar lo comprado, y solo si sabemos cuáles son sus notas
  const puedeValorar = estado.clienteId !== null && estado.pedidosOk && estado.misNotasOk;

  $('productos').innerHTML = visibles
    .map((p, indice) => {
      const agotado = p.stock <= 0;
      const categoria = estado.categorias.find((c) => c.id === p.categoria_id);
      const cantidad = cantidadEnCarrito(p.id);
      const stockCompleto = !agotado && cantidad >= p.stock;
      return `
      <article class="product-card">
        <div class="product-art art-tone-${(indice % 3) + 1}">
          <img class="product-photo" src="${rutaImagenProducto(p)}" alt="${esc(p.nombre)}" loading="lazy" decoding="async">
          <span class="product-art-number">${String(indice + 1).padStart(2, '0')}</span>
          <span class="product-category">${esc(categoria ? categoria.nombre : 'Selección')}</span>
        </div>
        <div class="product-content">
          <h3 class="product-name">${esc(p.nombre)}</h3>
          <p class="product-description">${esc(p.descripcion)}</p>
          <div class="product-rating">${htmlValoracion(p.id)}</div>
          ${puedeValorar && comprados.has(p.id) ? htmlMiNota(p) : ''}
          <div class="product-bottom">
            <span class="product-price">${eur.format(p.precio)}</span>
            <button type="button" class="add-button" data-anadir="${p.id}" ${agotado || stockCompleto ? 'disabled' : ''}>
              ${agotado ? 'Agotado' : stockCompleto ? 'Stock completo' : cantidad ? `Añadido · ${cantidad}` : 'Añadir +'}
            </button>
          </div>
          ${agotado ? '<div class="agotado">Ahora mismo no disponible</div>' : ''}
        </div>
      </article>`;
    })
    .join('');
}

function pintarClientes() {
  const selector = $('selector-cliente');
  if (!estado.clientes.length) {
    selector.innerHTML = '<option value="">Sin clientes</option>';
    selector.disabled = true;
    return;
  }
  selector.disabled = false;
  selector.innerHTML = estado.clientes
    .map((c) => `<option value="${c.id}" ${c.id === estado.clienteId ? 'selected' : ''}>${esc(c.nombre)}</option>`)
    .join('');
}

// Une las líneas con los datos del producto (si el producto ya no está, se ignora)
function lineasConProducto() {
  return estado.lineas
    .map((l) => ({ ...l, producto: estado.productos.find((p) => p.id === l.producto_id) }))
    .filter((l) => l.producto);
}

function pintarCarrito() {
  const lineas = lineasConProducto();
  const unidades = lineas.reduce((suma, l) => suma + l.cantidad, 0);
  const total = lineas.reduce((suma, l) => suma + centimos(l.producto.precio) * l.cantidad, 0) / 100;

  $('boton-carrito').querySelector('.cart-count').textContent = unidades;
  $('boton-carrito').setAttribute('aria-label', `Ver carrito, ${unidades} ${unidades === 1 ? 'artículo' : 'artículos'}`);
  $('total').textContent = eur.format(total);

  if (!lineas.length) {
    $('lineas').innerHTML = `
      <div class="carrito-vacio">
        <span class="empty-cart-icon" aria-hidden="true">⌑</span>
        <span>Tu carrito está esperando algo especial.</span>
      </div>`;
    return;
  }
  $('lineas').innerHTML = lineas
    .map(
      (l) => `
      <div class="linea-carrito">
        <div>
          <div class="cart-item-name">${esc(l.producto.nombre)}</div>
          <div class="cart-item-controls">
            <button type="button" class="btn-cantidad" data-menos="${l.producto_id}"
                    aria-label="Quitar una unidad de ${esc(l.producto.nombre)}">−</button>
            <span class="cantidad">${l.cantidad}</span>
            <button type="button" class="btn-cantidad" data-mas="${l.producto_id}"
                    aria-label="Añadir una unidad de ${esc(l.producto.nombre)}">+</button>
            <button type="button" class="btn-quitar" data-quitar="${l.producto_id}"
                    aria-label="Quitar ${esc(l.producto.nombre)} del carrito">×</button>
          </div>
        </div>
        <span class="cart-item-price">${eur.format((centimos(l.producto.precio) * l.cantidad) / 100)}</span>
      </div>`
    )
    .join('');
}

function pintarPedidos() {
  const contenedor = $('pedidos');

  if (estado.clienteId === null) {
    contenedor.innerHTML = '<div class="text-muted">Elige un cliente para ver sus pedidos.</div>';
    return;
  }
  if (!estado.pedidosOk) {
    contenedor.innerHTML = '<div class="text-muted">No se pueden mostrar los pedidos ahora mismo.</div>';
    return;
  }
  if (!estado.pedidos.length) {
    contenedor.innerHTML = `
      <div class="empty-orders">
        <div class="empty-orders-icon" aria-hidden="true">✳</div>
        <p>Todavía no has hecho ningún pedido.</p>
        <button type="button" class="btn btn-primary" data-vista="tienda">Descubrir la tienda</button>
      </div>`;
    return;
  }

  contenedor.innerHTML = estado.pedidos
    .map((p) => {
      const total = p.lineas.reduce((suma, l) => suma + centimos(l.precio) * l.cantidad, 0) / 100;
      const lineas = p.lineas
        .map(
          (l) => `<li>
                    <span>${l.cantidad} × ${esc(l.nombre)}</span>
                    <span>${eur.format((centimos(l.precio) * l.cantidad) / 100)}</span>
                  </li>`
        )
        .join('');
      return `
      <article class="pedido">
        <div class="pedido-heading">
          <div>
            <p class="pedido-label">PEDIDO</p>
            <h2>n.º ${p.id}</h2>
            <div class="fecha">${esc(fechaHora.format(new Date(p.fecha)))}</div>
          </div>
          <div class="pedido-total">${eur.format(total)}</div>
        </div>
        <ul>${lineas}</ul>
        <button type="button" class="btn btn-primary" data-repetir="${p.id}">Repetir pedido <span aria-hidden="true">↗</span></button>
      </article>`;
    })
    .join('');
}

function pintarVista() {
  const enTienda = estado.vista === 'tienda';
  $('vista-tienda').hidden = !enTienda;
  $('vista-pedidos').hidden = enTienda;
  $('nav-tienda').className = `nav-control ${enTienda ? 'is-active' : ''}`;
  $('nav-pedidos').className = `nav-control ${enTienda ? '' : 'is-active'}`;
  if (enTienda) {
    $('nav-tienda').setAttribute('aria-current', 'page');
    $('nav-pedidos').removeAttribute('aria-current');
  } else {
    $('nav-pedidos').setAttribute('aria-current', 'page');
    $('nav-tienda').removeAttribute('aria-current');
  }
}

function pintarTodo() {
  pintarCategorias();
  pintarProductos();
  pintarCarrito();
  pintarPedidos();
  pintarVista();
}

function cambiarVista(vista) {
  estado.vista = vista;
  pintarVista();
}

/* ---------- Acciones: carrito ---------- */

function cantidadEnCarrito(productoId) {
  const linea = estado.lineas.find((l) => l.producto_id === productoId);
  return linea ? linea.cantidad : 0;
}

async function cambiarCantidad(productoId, nueva) {
  if (estado.ocupado) return;
  const producto = estado.productos.find((p) => p.id === productoId);
  if (!producto) return;

  if (estado.clienteId === null) {
    mostrarAviso('Elige un cliente para usar el carrito.', 'warning', 3000);
    return;
  }
  if (nueva > producto.stock) {
    mostrarAvisoStock(producto);
    return;
  }

  const cantidadAnterior = cantidadEnCarrito(productoId);
  let stockCompleto = false;
  estado.ocupado = true;
  try {
    await datos.fijarCantidad(estado.clienteId, productoId, nueva);
    const resto = estado.lineas.filter((l) => l.producto_id !== productoId);
    estado.lineas = nueva > 0 ? [...resto, { producto_id: productoId, cantidad: nueva }] : resto;
    stockCompleto = producto.stock > 0 && nueva === producto.stock && cantidadAnterior < producto.stock;
  } catch (e) {
    mostrarAviso(datos.mensajeError(e, 'guardar'));
  } finally {
    estado.ocupado = false;
  }
  pintarCarrito();
  pintarProductos();
  if (stockCompleto) mostrarAvisoStock(producto);
}

async function comprar() {
  if (estado.ocupado) return;
  if (estado.clienteId === null) {
    mostrarAviso('Elige un cliente para comprar.', 'warning', 3000);
    return;
  }
  if (!lineasConProducto().length) {
    mostrarAviso('El carrito está vacío.', 'warning', 3000);
    return;
  }

  estado.ocupado = true;
  let comprado = false;
  let pedidoId = null;
  try {
    pedidoId = await datos.comprar(estado.clienteId);
    estado.lineas = [];
    comprado = true;
  } catch (e) {
    mostrarAviso(datos.mensajeError(e, 'comprar'));
  } finally {
    estado.ocupado = false;
  }
  pintarCarrito();

  if (comprado) {
    cerrarCarrito();
    mostrarConfirmacionPedido(pedidoId);
    // El pedido nuevo tiene que salir arriba en «Mis pedidos», y lo comprado ya se puede valorar
    await recargarPedidos();
    pintarProductos();
    pintarPedidos();
  }
}

/* ---------- Acciones: pedidos ---------- */

async function recargarPedidos() {
  const cliente = estado.clienteId;
  try {
    const pedidos = await datos.pedidos(cliente);
    if (cliente !== estado.clienteId) return;
    estado.pedidos = pedidos;
    estado.pedidosOk = true;
  } catch (e) {
    if (cliente !== estado.clienteId) return;
    estado.pedidosOk = false;
    mostrarAviso(datos.mensajeError(e, 'pedidos'));
  }
}

async function repetirPedido(pedidoId) {
  if (estado.ocupado) return;
  const pedido = estado.pedidos.find((p) => p.id === pedidoId);
  if (!pedido || estado.clienteId === null) return;

  estado.ocupado = true;
  let resultado = null;
  try {
    // 1. Stock de ahora mismo (puede haber cambiado desde que se hizo el pedido)
    const stock = await datos.stockActual(pedido.lineas.map((l) => l.producto_id));

    // 2. Meter lo que se pueda y apuntar lo que falte
    const nuevas = [];
    const faltas = [];
    for (const linea of pedido.lineas) {
      const hay = stock.get(linea.producto_id) ?? 0;
      const yaEnCarrito = cantidadEnCarrito(linea.producto_id);
      const anadir = Math.min(linea.cantidad, Math.max(0, hay - yaEnCarrito));

      if (anadir > 0) nuevas.push({ producto_id: linea.producto_id, cantidad: yaEnCarrito + anadir });
      if (anadir < linea.cantidad) {
        const motivo = hay <= 0 ? 'sin stock' : anadir === 0 ? 'no queda más stock' : `solo ${anadir} de ${linea.cantidad}`;
        faltas.push(`${linea.nombre} (${motivo})`);
      }
    }

    // 3. Guardar el carrito en la base de datos (una sola petición)
    if (nuevas.length) await datos.anadirLineas(estado.clienteId, nuevas);

    // 4. Actualizar la pantalla
    for (const n of nuevas) {
      estado.lineas = [...estado.lineas.filter((l) => l.producto_id !== n.producto_id), n];
    }
    for (const [id, hay] of stock) {
      const producto = estado.productos.find((p) => p.id === id);
      if (producto) producto.stock = hay;
    }
    resultado = { faltas };
  } catch (e) {
    mostrarAviso(datos.mensajeError(e, 'repetir'));
  } finally {
    estado.ocupado = false;
  }

  if (!resultado) return;
  limpiarAvisosPasajeros(); // que no se acumulen el «Pedido añadido» de antes y el aviso de ahora
  if (resultado.faltas.length) {
    mostrarAviso(`No se ha podido añadir todo: ${resultado.faltas.join(', ')}.`, 'warning', 10000);
  } else {
    mostrarAviso('Pedido añadido al carrito.', 'success', 3000);
  }
  pintarCarrito();
  pintarProductos();
  cambiarVista('tienda'); // para que se vea el carrito lleno
}

/* ---------- Acciones: valoraciones ---------- */

async function valorar(productoId, estrellas) {
  if (estado.ocupado || estado.clienteId === null) return;
  if (!productosComprados().has(productoId)) return; // la base de datos también lo impide (RLS)

  const cliente = estado.clienteId;
  estado.ocupado = true;
  let guardada = false;
  try {
    await datos.valorar(cliente, productoId, estrellas);
    guardada = true;
  } catch (e) {
    mostrarAviso(datos.mensajeError(e, 'valorar'));
  } finally {
    estado.ocupado = false;
  }
  if (!guardada) return;

  if (cliente === estado.clienteId) estado.misNotas.set(productoId, estrellas);
  try {
    estado.resumen = await datos.resumenValoraciones();
    estado.resumenOk = true;
  } catch (e) {
    mostrarAviso(datos.mensajeError(e, 'valoraciones'));
  }
  pintarProductos();
}

/* ---------- Cambio de cliente y arranque ---------- */

async function seleccionarCliente(id) {
  estado.clienteId = id;
  const miToken = ++estado.token;

  if (id === null) {
    estado.lineas = [];
    estado.pedidos = [];
    estado.pedidosOk = false;
    estado.misNotas = new Map();
    estado.misNotasOk = false;
    pintarTodo();
    return;
  }

  const [carrito, pedidos, notas] = await Promise.allSettled([
    datos.cargarCarrito(id),
    datos.pedidos(id),
    datos.misValoraciones(id),
  ]);
  if (miToken !== estado.token) return; // el usuario cambió de cliente mientras cargaba

  if (carrito.status === 'fulfilled') {
    estado.lineas = carrito.value;
  } else {
    estado.lineas = [];
    mostrarAviso(datos.mensajeError(carrito.reason, 'carrito'));
  }

  estado.pedidosOk = pedidos.status === 'fulfilled';
  estado.pedidos = estado.pedidosOk ? pedidos.value : [];
  if (!estado.pedidosOk) mostrarAviso(datos.mensajeError(pedidos.reason, 'pedidos'));

  estado.misNotasOk = notas.status === 'fulfilled';
  estado.misNotas = estado.misNotasOk ? notas.value : new Map();
  if (!estado.misNotasOk) mostrarAviso(datos.mensajeError(notas.reason, 'valoraciones'));

  pintarTodo();
}

async function iniciar() {
  limpiarAvisos();
  const [catalogo, clientes, resumen] = await Promise.allSettled([
    datos.catalogo(),
    datos.clientes(),
    datos.resumenValoraciones(),
  ]);

  if (catalogo.status === 'fulfilled') {
    estado.categorias = catalogo.value.categorias;
    estado.productos = catalogo.value.productos;
  } else {
    mostrarAviso(datos.mensajeError(catalogo.reason, 'catalogo'));
  }

  if (clientes.status === 'fulfilled') {
    estado.clientes = clientes.value;
  } else {
    mostrarAviso(datos.mensajeError(clientes.reason, 'clientes'));
  }

  if (resumen.status === 'fulfilled') {
    estado.resumen = resumen.value;
    estado.resumenOk = true;
  } else {
    mostrarAviso(datos.mensajeError(resumen.reason, 'valoraciones'));
  }

  const primero = estado.clientes.length ? estado.clientes[0].id : null;
  estado.clienteId = primero;
  pintarClientes();
  pintarTodo();
  await seleccionarCliente(primero);
}

/* ---------- Eventos ---------- */

$('busqueda-productos').addEventListener('input', () => {
  estado.busqueda = $('busqueda-productos').value;
  pintarProductos();
});

document.addEventListener('click', (evento) => {
  const boton = evento.target.closest('button');
  if (!boton) return;
  const d = boton.dataset;

  if ('carritoCerrar' in d) {
    cerrarCarrito(true);
    return;
  }
  if (boton.id === 'boton-carrito') {
    abrirCarrito();
    return;
  }

  if ('vista' in d) {
    cerrarCarrito();
    cambiarVista(d.vista);
  } else if ('categoria' in d) {
    estado.categoriaActiva = d.categoria === '' ? null : Number(d.categoria);
    pintarCategorias();
    pintarProductos();
  } else if ('anadir' in d) {
    cambiarCantidad(Number(d.anadir), cantidadEnCarrito(Number(d.anadir)) + 1);
  } else if ('mas' in d) {
    cambiarCantidad(Number(d.mas), cantidadEnCarrito(Number(d.mas)) + 1);
  } else if ('menos' in d) {
    cambiarCantidad(Number(d.menos), cantidadEnCarrito(Number(d.menos)) - 1);
  } else if ('quitar' in d) {
    cambiarCantidad(Number(d.quitar), 0);
  } else if ('repetir' in d) {
    repetirPedido(Number(d.repetir));
  } else if ('valorar' in d) {
    valorar(Number(d.valorar), Number(d.estrellas));
  }
});

document.addEventListener('keydown', (evento) => {
  const overlay = $('cart-overlay');
  if (overlay.hidden) return;

  if (evento.key === 'Escape') {
    evento.preventDefault();
    cerrarCarrito(true);
    return;
  }
  if (evento.key !== 'Tab') return;

  const controles = [...$('carrito').querySelectorAll('button:not([disabled]), a[href], select:not([disabled])')];
  if (!controles.length) return;
  const primero = controles[0];
  const ultimo = controles[controles.length - 1];
  if (evento.shiftKey && document.activeElement === primero) {
    evento.preventDefault();
    ultimo.focus();
  } else if (!evento.shiftKey && document.activeElement === ultimo) {
    evento.preventDefault();
    primero.focus();
  }
});

$('selector-cliente').addEventListener('change', (evento) => {
  const id = evento.target.value === '' ? null : Number(evento.target.value);
  seleccionarCliente(id);
});

$('boton-comprar').addEventListener('click', comprar);

iniciar();
