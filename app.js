// 1. Registro del Service Worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then((registration) => {
        console.log('[App] Service Worker registrado con éxito. Scope:', registration.scope);
      })
      .catch((error) => {
        console.error('[App] Error al registrar el Service Worker:', error);
      });
  });

  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data && event.data.tipo === 'OUTBOX_SINCRONIZADO') {
      console.log('[UI] Confirmación recibida del Service Worker. Actualizando bandeja...');
      renderizarColaOutbox();
    }
  });
}

function procesarEnvioReporte(datosFormulario) {
  const endpoint = 'https://jsonplaceholder.typicode.com/posts';

  // Crear el registro local con un estado explícito. Ningún envío offline
  // debe terminar marcado como 'sincronizado'.
  const guardarComo = (estado) => guardarRegistro({
    ...datosFormulario,
    estado: estado,
    fechaCreacion: Date.now()
  });

  // Ruta común para TODO envío que no pudo completarse: persistir como
  // 'pendiente' y pedirle al SW que programe la etiqueta de Background Sync.
  const encolarYRegistrarSync = () => {
    console.warn('[Outbox] Encolando en IndexedDB y registrando sync-reportes...');

    return guardarComo('pendiente')
      .then(() => {
        // Detección de soporte para Background Sync API
        if ('serviceWorker' in navigator && 'SyncManager' in window) {
          return navigator.serviceWorker.ready
            .then((registro) => {
              console.log('[Outbox] Registrando etiqueta sync-reportes en el SW...');
              return registro.sync.register('sync-reportes');
            });
        }
      });
  };

  let operacion;

  if (!navigator.onLine) {
    // Sin conexión confirmada: ni intentar el fetch. El Service Worker podría
    // responder con una respuesta sintética (ok=true) y ensuciar el estado.
    console.warn('[Outbox] Sin conexión. Encolando transacción localmente...');
    operacion = encolarYRegistrarSync();
  } else {
    operacion = fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(datosFormulario)
    })
      .then((respuesta) => {
        if (!respuesta.ok) throw new Error('Error HTTP del servidor');
        return respuesta.json();
      })
      .then(() => {
        // Envío exitoso en vivo: registrar en bitácora local como sincronizado
        return guardarComo('sincronizado');
      })
      .catch(() => {
        // Falla de red o HTTP: misma ruta que el modo offline (sync incluido)
        return encolarYRegistrarSync();
      });
  }

  // Actualizar la lista visual en ambos escenarios
  return operacion.then(() => renderizarColaOutbox());
}

function sincronizarPendientesFallback() {
  if (!navigator.onLine) {
    console.warn('[Outbox] Sin conexión. La sincronización se pospone.');
    return Promise.resolve();
  }

  console.log('[Outbox] Conexión detectada. Buscando registros pendientes...');

  return obtenerTodosLosRegistros()
    .then((registros) => {
      const pendientes = registros.filter((item) => item.estado === 'pendiente');

      if (pendientes.length === 0) {
        console.log('[Outbox] No hay transacciones pendientes por sincronizar.');
        return;
      }

      // Convertir cada registro pendiente en una promesa de envío + actualización
      const promesasDeEnvio = pendientes.map((item) => {
        return fetch('https://jsonplaceholder.typicode.com/posts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: item.titulo, body: item.descripcion })
        })
          .then((res) => {
            if (!res.ok) throw new Error('Falla al reintentar envío');
            // Actualizar estado en IndexedDB de 'pendiente' a 'sincronizado'
            return actualizarEstadoRegistro(item.id, 'sincronizado');
          });
      });

      // Esperar a que todos los reenvíos concluyan
      return Promise.all(promesasDeEnvio);
    })
    .then(() => {
      return renderizarColaOutbox();
    })
    .catch((error) => {
      console.error('[Outbox] Error durante la sincronización masiva:', error);
    });
}

// Escuchar el regreso de la conectividad
window.addEventListener('online', () => {
  actualizarIndicadorRed();

  // Degradación elegante: Solo sincronizar desde UI si el navegador NO soporta Background Sync (ej. Safari/iOS)
  if (!('SyncManager' in window)) {
    console.log('[Outbox] Navegador sin SyncManager. Ejecutando fallback por evento online...');
    sincronizarPendientesFallback();
  }
});

window.addEventListener('offline', actualizarIndicadorRed);

// Actualiza el badge de conectividad del encabezado
function actualizarIndicadorRed() {
  const badge = document.getElementById('badge-red');
  if (!badge) return;

  if (navigator.onLine) {
    badge.textContent = 'En Línea';
    badge.className = 'badge online';
  } else {
    badge.textContent = 'Sin Conexión';
    badge.className = 'badge offline';
  }
}

// Operación READ: pintar la bandeja de salida con los registros persistidos
function renderizarColaOutbox() {
  return obtenerTodosLosRegistros()
    .then((registros) => {
      const lista = document.getElementById('lista-outbox');
      lista.innerHTML = '';

      registros.forEach((item) => {
        const li = document.createElement('li');

        const titulo = document.createElement('strong');
        titulo.textContent = item.titulo;

        const estado = document.createElement('span');
        estado.className = 'estado-' + item.estado;
        estado.textContent = item.estado;

        const hora = document.createElement('small');
        hora.textContent = new Date(item.fechaCreacion).toLocaleTimeString();

        li.appendChild(titulo);
        li.appendChild(estado);
        li.appendChild(hora);
        lista.appendChild(li);
      });
    })
    .catch((error) => {
      console.error('[Outbox] Error al leer la cola local:', error);
    });
}

// Conexión del formulario con el flujo Outbox
document.getElementById('form-incidencia').addEventListener('submit', (e) => {
  e.preventDefault();

  const datosFormulario = {
    titulo: document.getElementById('titulo').value.trim(),
    descripcion: document.getElementById('descripcion').value.trim()
  };

  procesarEnvioReporte(datosFormulario);
  e.target.reset();
});

// Operación DELETE: purgar únicamente los registros sincronizados
document.getElementById('btn-purgar').addEventListener('click', () => {
  obtenerTodosLosRegistros()
    .then((registros) => {
      const sincronizados = registros.filter((item) => item.estado === 'sincronizado');
      return Promise.all(sincronizados.map((item) => eliminarRegistro(item.id)));
    })
    .then(() => {
      return renderizarColaOutbox();
    })
    .catch((error) => {
      console.error('[Outbox] Error durante la purga de registros:', error);
    });
});

// Carga inicial de la interfaz
document.addEventListener('DOMContentLoaded', () => {
  actualizarIndicadorRed();
  renderizarColaOutbox();
});