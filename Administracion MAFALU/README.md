# Administración MAFALU

Aplicación web en tiempo real para la gestión de **cobros semanales**, **ventas de maquinaria en cuotas**, **clientes**, **taller de reparaciones** y **gastos**.

## Subir a la nube 24/7 (Railway — recomendado para que funcione sin tu Mac)

1. Creá una cuenta en [GitHub](https://github.com) y subí esta carpeta a un repositorio privado (el archivo `.gitignore` ya protege tu carpeta local `data/`).
2. Creá una cuenta en [Railway](https://railway.com) → **New Project → Deploy from GitHub repo** y elegí el repositorio de MAFALU.
3. En el servicio de Railway, agregá un **Volume** (disco persistente) montado en **`/app/data`** para que la base de datos `mafalu.db` se guarde siempre aunque se actualice la app.
4. En **Variables** dentro de Railway, agregá:
   - `MAFALU_PASSWORD` = la clave que quieran usar para iniciar sesión.
5. En **Settings → Networking → Generate Domain**, Railway te da tu dirección privada `https://...up.railway.app`.
6. Para pasar lo que ya cargaste en tu Mac:
   - En tu Mac tocá **Configuración → ⬇ Descargar Respaldo (JSON)**.
   - Entrá a la nueva web en Railway, iniciá sesión y tocá **Configuración → ⬆ Importar Respaldo (JSON)**.
7. En la PC de tu papá y la de Administración (Windows), abrí esa dirección en Chrome/Edge → `⋮` → **Instalar página como app** para dejarla como ícono en el Escritorio.

## Uso local (opcional)
- **Mac**: `Iniciar MAFALU.command`
- **Windows**: `Iniciar MAFALU.bat`
- **Terminal**: `npm start`

## Pruebas automáticas
```bash
npm test
```
