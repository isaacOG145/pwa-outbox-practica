importScripts('./db-helper.js')

const CACHE_STATIC_NAME = 'static-outbox-v2';
const CACHE_DYNAMIC_NAME = 'dynamic-v3';
const DYNAMIC_LIMIT = 5; // Límite máximo de elementos en caché dinámica
const TTL_MAX_SECONDS = 30; // Tiempo de vida máximo de 30 segundos para pruebas

const STATIC_FILES = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './db-helper.js',
  './manifest.json'
];

//Funciones auxiliares
function cleanLimitedCache(cacheName, maxElements){
  return caches.open(cacheName)
    .then((cache) => {
      return cache.keys()
        .then((keys) => {
          if (keys.length > maxElements) {
            return cache.delete(keys[0])
              .then(() => cleanLimitedCache(cacheName, maxElements));
          }
        });
    });
}

function createResponseWithTimestamp(originalResponse) {
  
  const newHeaders = new Headers(originalResponse.headers);
  newHeaders.append('x-sw-timestamp', Date.now().toString());

  return originalResponse.blob()
    .then((blobBody) => {
      return new Response(blobBody, {
        status: originalResponse.status,
        statusText: originalResponse.statusText,
        headers: newHeaders
      });
    });
}

function isFreshResponse(response, maxSeconds) {
  if (!response) return false;

  const savedTimestamp = response.headers.get('x-sw-timestamp');
  if (!savedTimestamp) return false; 

  const savedDate = parseInt(savedTimestamp, 10);
  const currentDate = Date.now();
  const secondsDifference = (currentDate - savedDate) / 1000;

  console.log(`[SW] Edad del recurso inyectado: ${secondsDifference.toFixed(1)}s (Maximo permitido: ${maxSeconds}s)`);

  return secondsDifference < maxSeconds;
}

function notificarClientesActualizacion() {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then((clientes) => {
      clientes.forEach((cliente) => {
        cliente.postMessage({
          tipo: 'OUTBOX_SINCRONIZADO',
          timestamp: Date.now()
        });
      });
    });
}

function sincronizarPendientesSW() {
  console.log('[SW-Sync] Ejecutando barrido de transacciones pendientes...');

  return obtenerTodosLosRegistros()
    .then((registros) => {
      const pendientes = registros.filter((item) => item.estado === 'pendiente');

      if (pendientes.length === 0) {
        console.log('[SW-Sync] Cola limpia. Nada por sincronizar.');
        return;
      }

      const promesasDeEnvio = pendientes.map((item) => {
        return fetch('https://jsonplaceholder.typicode.com/posts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: item.titulo,
            body: item.descripcion
          })
        })
          .then((respuesta) => {
            if (!respuesta.ok) {
              throw new Error(`Error HTTP ${respuesta.status} al sincronizar ID ${item.id}`);
            }
            return actualizarEstadoRegistro(item.id, 'sincronizado');
          });
      });

      return Promise.all(promesasDeEnvio)
        .then(() => notificarClientesActualizacion());
    });
}

function cacheFirst(request) {
  return caches.match(request)
    .then((cachedResponse) => {
      if (cachedResponse && isFreshResponse(cachedResponse, TTL_MAX_SECONDS)) {
        return cachedResponse;
      }

      console.log('[SW] Recurso no disponible o expirado. Solicitando a la red:', request.url);

      return fetch(request)
        .then((networkResponse) => {
          
          return createResponseWithTimestamp(networkResponse)
            .then((responseWithTimestamp) => {
              return caches.open(CACHE_STATIC_NAME)
                .then((cache) => {
                  cache.put(request, responseWithTimestamp.clone());
                  return responseWithTimestamp;
                });
            });
        });
    });
}

function networkFirst(request) {
  return fetch(request)
    .then((networkResponse) => {
      if (networkResponse.status === 200) {
        
        return createResponseWithTimestamp(networkResponse)
          .then((responseWithTimestamp) => {
            return caches.open(CACHE_DYNAMIC_NAME)
              .then((cache) => {
                cache.put(request, responseWithTimestamp.clone());
                cleanLimitedCache(CACHE_DYNAMIC_NAME, DYNAMIC_LIMIT);
                return responseWithTimestamp;
              });
          });
      }
      return networkResponse;
    })
    .catch(() => {
      console.warn('[SW] Falla de red. Verificando respaldo en caché con TTL inyectado...');

      return caches.match(request)
        .then((cachedResponse) => {
          if (cachedResponse && isFreshResponse(cachedResponse, TTL_MAX_SECONDS)) {
            return cachedResponse;
          }

          return new Response(
            JSON.stringify({
              error: true,
              message: "Connection failed and local data has expired or does not exist."
            }),
            { headers: { 'Content-Type': 'application/json' } }
          );
        });
    });
}

//fase instalar
//fase instalar
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_STATIC_NAME)
      .then((cache) => {
        console.log('[SW] Precargando archivos estáticos con timestamp...');
        
        // Mapeamos cada archivo para descargarlo, inyectarle el timestamp y guardarlo
        const cachePromises = STATIC_FILES.map((url) => {
          return fetch(url)
            .then((response) => {
              if (!response.ok) {
                throw new Error(`Error al precargar ${url}: ${response.status}`);
              }
              return createResponseWithTimestamp(response);
            })
            .then((responseWithTimestamp) => {
              return cache.put(url, responseWithTimestamp);
            });
        });

        return Promise.all(cachePromises);
      })
      .then(() => self.skipWaiting())
  );
});

//fase activar
self.addEventListener('activate', (event) => {
  const whiteList = [CACHE_STATIC_NAME, CACHE_DYNAMIC_NAME];

  event.waitUntil(
    caches.keys()
      .then((cacheNames) => {
        return Promise.all(
          cacheNames.map((cacheName) => {
            if (!whiteList.includes(cacheName)) {
              console.log('[SW] Purgando contenedor obsoleto:', cacheName);
              return caches.delete(cacheName);
            }
          })
        );
      })
      .then(() => self.clients.claim())
  );
});

self.addEventListener('sync', (event) => {
  console.log('[SW-Sync] Evento sync disparado con etiqueta:', event.tag);

  if (event.tag === 'sync-reportes') {
    event.waitUntil(
      sincronizarPendientesSW()
        .catch((error) => {
          console.error('[SW-Sync] Falla en sincronización; el navegador reintentará luego:', error);
          // Relanzar el error indica al navegador que debe programar un reintento automático
          throw error;
        })
    );
  }
});


self.addEventListener('fetch', (event) => {
  // Los envíos (POST) no se interceptan: deben ir a la red y fallar
  // naturalmente cuando no hay conexión para que la app los encole.
  if (event.request.method !== 'GET') {
    return;
  }

  const url = new URL(event.request.url);

  // Rutas estáticas locales
  if (url.origin === location.origin && !url.pathname.includes('/api/')) {
    event.respondWith(cacheFirst(event.request));
    return;
  }
  // Rutas a APIs dinámicas
  if (url.hostname.includes('jsonplaceholder.typicode.com')) {
    event.respondWith(networkFirst(event.request));
    return;
  }
});
