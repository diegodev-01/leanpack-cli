# Planificación del Proyecto: Analizador de Tamaño y Dependencias para Paquetes Serverless

## 1. Visión y Objetivo

Construir una herramienta **CLI** (`sls-analyze`) que inspeccione una carpeta de proyecto Serverless antes del empaquetado, detecte librerías pesadas y archivos innecesarios, genere un paquete optimizado (`.zip`), lo suba a **Amazon S3** y emita un reporte detallado de reducción de peso.

**Valor técnico:**

* Reduce el tamaño del artefacto de despliegue para mejorar tiempos de *cold start* y agilizar pipelines CI/CD.
* Unifica en un solo comando cuatro tareas habituales: auditoría previa de peso/dependencias, limpieza y empaquetado, subida a S3 y reporte comparativo.
* Se distribuye como herramienta CLI ejecutable (ej. vía `npm` con entrada `"bin"` o releases en GitHub).

---

## 2. Alcance del MVP (`v0.1.0`) vs. Futuras Versiones

### Incluye en el MVP (`v0.1.0`)

* **Runtime objetivo:** Proyectos Serverless en Node.js / TypeScript.
* **Inspección previa:** Escaneo recursivo de directorio, cálculo de tamaño total inicial, detección de dependencias más pesadas en `node_modules` y detección de archivos innecesarios (`test/`, `__tests__/`, `*.test.*`, `*.spec.*`, `*.map`, `README.md`, `CHANGELOG.md`, `LICENSE`, `.git/`, etc.).
* **Optimización y empaquetado:** Filtrado de archivos basura, empaquetado/bundling opcional con `esbuild` y generación de archivo `.zip` optimizado.
* **Subida a AWS S3:** Carga del `.zip` al bucket configurado con metadatos básicos y soporte para `--no-upload` para pruebas locales.
* **Reporte de resultados:** Salida legible en consola y exportación opcional a JSON (`--json`) con tamaño inicial, tamaño final, ahorro en bytes/`%` y *top* de elementos pesados.

### Fuera del alcance inicial (`v0.2.0+`)

* Soporte nativo para otros runtimes (Python, Go, Java).
* Estimación predictiva de *cold start* basada en memoria/tamaño del bundle.
* Historial comparativo entre ejecuciones o dashboard web.
* Imagen oficial en Docker Hub / GHCR para CI/CD.

---

## 3. Contrato del CLI y Reporte

### Comando y Banderas

```bash
sls-analyze [ruta] [opciones]
```

| Opción | Descripción | Valor por defecto |
| :--- | :--- | :--- |
| `[ruta]` | Carpeta del proyecto a analizar | `.` (directorio actual) |
| `--bucket <nombre>` | Bucket de Amazon S3 donde subir el paquete | Requerido salvo `--no-upload` |
| `--prefix <ruta>` | Prefijo/carpeta dentro del bucket S3 | `""` |
| `--no-upload` | Ejecuta inspección, optimización y reporte sin subir a S3 | `false` |
| `--json [ruta]` | Exporta el reporte en formato JSON | Desactivado |
| `--max-mb <numero>` | Umbral máximo permitido en MB (falla con código `1` si se excede) | Sin límite |

### Estructura del Reporte (`Report`)

```json
{
  "timestamp": "2026-11-30T05:00:00Z",
  "projectPath": "./mi-funcion",
  "originalBytes": 47185920,
  "optimizedBytes": 4404019,
  "savedBytes": 42781901,
  "reductionPercent": 90.67,
  "topDependencies": [
    { "name": "aws-sdk", "bytes": 18500000 },
    { "name": "lodash", "bytes": 5400000 }
  ],
  "removedFilesCount": 342,
  "s3": {
    "uploaded": true,
    "bucket": "mi-bucket-lambda",
    "key": "lambdas/auth/bundle-1732942800.zip",
    "uri": "s3://mi-bucket-lambda/lambdas/auth/bundle-1732942800.zip"
  }
}
```

---

## 4. Arquitectura y Diagramas UML (PlantUML)

> **Nota:** Puedes guardar cada bloque `@startuml ... @enduml` como archivos independientes dentro de `docs/diagrams/` (`classes.puml`, `sequence.puml`, `components.puml`, `activities.puml`).

### 4.1 Diagrama de Clases (`docs/diagrams/classes.puml`)

Define la estructura estática de los módulos, responsabilidades y modelos de datos del sistema.

```plantuml
@startuml
skinparam classAttributeIconSize 0
skinparam shadowing false

class CLI {
  +parseArgs(argv)
  +run(options)
}

class ProjectInspector {
  +scanDirectory(path) : InspectionReport
  +findHeavyDependencies(lockOrPkg) : DependencyInfo[]
  +findUnnecessaryFiles(files) : FileInfo[]
}

class BundleOptimizer {
  +buildBundle(entryPoints, config) : BundleResult
  +pruneUnwantedFiles(files, rules) : FileInfo[]
  +createArchive(files, outputPath) : ArchiveInfo
}

class S3Uploader {
  +uploadArtifact(filePath, bucket, key) : UploadResult
  +attachMetadata(key, metrics) : void
}

class SizeReporter {
  +generateReport(beforeStats, afterStats, uploadInfo) : Report
  +printConsole(report) : void
  +exportJson(report, outPath) : void
}

class InspectionReport {
  +totalBytes : number
  +dependencies : DependencyInfo[]
  +unnecessaryFiles : FileInfo[]
}

class Report {
  +originalBytes : number
  +optimizedBytes : number
  +reductionPercent : number
  +s3Uri : string
  +topOffenders : string[]
}

CLI --> ProjectInspector : solicita inspeccion
CLI --> BundleOptimizer : solicita empaquetado
CLI --> S3Uploader : solicita subida
CLI --> SizeReporter : solicita reporte

ProjectInspector --> InspectionReport : produce
BundleOptimizer --> S3Uploader : entrega artefacto
SizeReporter --> Report : genera
@enduml
```

### 4.2 Diagrama de Secuencia (`docs/diagrams/sequence.puml`)

Define el orden cronológico de interacción entre el usuario, el CLI y los módulos internos.

```plantuml
@startuml
skinparam shadowing false
autonumber

actor Usuario
participant "CLI" as CLI
participant "ProjectInspector" as Inspector
participant "BundleOptimizer" as Optimizer
participant "S3Uploader" as S3
participant "SizeReporter" as Reporter

Usuario -> CLI : ejecutar comando (ruta, bucket, flags)
CLI -> Inspector : scanDirectory(ruta)
Inspector --> CLI : InspectionReport (peso inicial, deps, archivos basura)

CLI -> Optimizer : pruneUnwantedFiles(archivos, reglas)
Optimizer -> Optimizer : buildBundle(entryPoints, config)
Optimizer -> Optimizer : createArchive(archivosLimpios, salida)
Optimizer --> CLI : ArchiveInfo (ruta .zip, peso optimizado)

alt --no-upload no activo
    CLI -> S3 : uploadArtifact(archivoZip, bucket, key)
    S3 --> CLI : UploadResult (s3Uri, etag)
end

CLI -> Reporter : generateReport(inspectionReport, archiveInfo, uploadResult)
Reporter -> Reporter : printConsole(report)
opt --json activo
    Reporter -> Reporter : exportJson(report, rutaJson)
end
Reporter --> CLI : Report

CLI --> Usuario : Resumen final y código de salida
@enduml
```

### 4.3 Diagrama de Componentes y Despliegue (`docs/diagrams/components.puml`)

Define los entornos de ejecución (local / runner CI/CD y nube de AWS) y los artefactos involucrados.

```plantuml
@startuml
skinparam shadowing false
left to right direction

node "Entorno Local / Runner CI/CD" {
  component [CLI (sls-analyze)] as CLI
  folder "Proyecto Serverless\n(src, package.json, node_modules)" as ProjectDir
  artifact "Paquete Optimizado\n(bundle.zip)" as ZipArtifact
  file "Reporte\n(consola / report.json)" as ReportOut
}

cloud "AWS Cloud" {
  database "Amazon S3 Bucket\n(s3://bucket-artefactos)" as S3Bucket
}

CLI --> ProjectDir : lee y escanea archivos
CLI --> ZipArtifact : genera paquete limpio
CLI --> ReportOut : escribe metricas
CLI --> S3Bucket : sube artefacto (AWS SDK / HTTPS)
@enduml
```

### 4.4 Diagrama de Actividades y Flujo de Errores (`docs/diagrams/activities.puml`)

Define las validaciones, decisiones de flujo, manejo de fallos y códigos de salida (`0` éxito, `1` error/umbral excedido).

```plantuml
@startuml
skinparam shadowing false

start
:Parsear argumentos y opciones CLI;

if (¿La ruta del proyecto existe?) then (no)
  :Mostrar error: carpeta no encontrada;
  :Salir con código 1;
  stop
else (sí)
endif

:Escanear proyecto y medir peso inicial;
:Detectar dependencias pesadas y archivos basura;
:Limpiar archivos innecesarios y generar bundle optimizado;

if (¿Se generó el paquete sin errores?) then (no)
  :Mostrar error de empaquetado;
  :Limpiar archivos temporales si existen;
  :Salir con código 1;
  stop
else (sí)
endif

if (¿La bandera --no-upload está activa?) then (sí)
  :Omitir subida a S3;
else (no)
  if (¿Hay bucket configurado y credenciales válidas?) then (no)
    :Mostrar error de configuración/permisos S3;
    :Salir con código 1;
    stop
  else (sí)
    :Subir paquete a S3;
    if (¿Subida exitosa?) then (no)
      :Mostrar error al subir a S3;
      :Salir con código 1;
      stop
    else (sí)
      :Registrar URI y metadatos del objeto;
    endif
  endif
endif

:Calcular reducción de peso y generar reporte;
:Imprimir reporte en consola;

if (¿Se pidió exportar JSON?) then (sí)
  :Guardar reporte en archivo JSON;
else (no)
endif

if (¿Supera --max-mb y está activo modo estricto?) then (sí)
  :Advertir umbral excedido;
  :Salir con código 1;
  stop
else (no)
  :Salir con código 0;
  stop
endif
@enduml
```

---

## 5. Estrategia de AWS S3 y Seguridad

* **Autenticación:** Cadena estándar de credenciales del AWS SDK (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, perfiles locales en `~/.aws/credentials` o roles IAM en CI/CD). Nunca se aceptan credenciales por flags de línea de comandos.
* **Nomenclatura en S3:** `<prefix>/<nombre-proyecto>-<timestamp-o-hash>.zip` para mantener trazabilidad y evitar sobrescrituras accidentales.
* **Permisos IAM mínimos requeridos:** `s3:PutObject` (y `s3:PutObjectTagging` si se adjuntan métricas de reducción como etiquetas).
* **Limpieza ante fallos:** Si ocurre un error durante la compresión o subida, el CLI elimina archivos temporales locales y devuelve código de salida `1`.

---

## 6. Estructura del Repositorio

```text
sls-size-analyzer/
├── docs/
│   └── diagrams/
│       ├── classes.puml        # Diagrama de clases
│       ├── sequence.puml       # Diagrama de secuencia
│       ├── components.puml     # Diagrama de componentes y despliegue
│       └── activities.puml     # Diagrama de actividades y errores
├── src/
│   ├── cli.ts                  # Punto de entrada (bin) y parseo de flags
│   ├── inspector/              # Escaneo de directorio, dependencias y archivos basura
│   ├── optimizer/              # Reglas de limpieza, bundling y generación de .zip
│   ├── s3/                     # Cliente AWS SDK v3 para subida a S3
│   ├── reporter/               # Formateo en consola y exportación JSON
│   └── types/                  # Interfaces TypeScript compartidas
├── tests/                      # Pruebas unitarias, fixtures locales y mocks de S3
├── PLANNING.md                 # Este documento de planificación
├── README.md                   # Guía de instalación, uso y ejemplos
├── package.json                # Configuración de paquete y campo "bin"
└── tsconfig.json               # Configuración de TypeScript
```

---

## 7. Roadmap de Implementación y Plan de Pruebas

### Fases de Desarrollo

1. **Fase 1 – Base del proyecto:** Inicializar repositorio, `package.json` (con `"bin"`), `tsconfig.json`, estructura de carpetas y CLI mínimo con parseo de argumentos.
2. **Fase 2 – Inspector (`ProjectInspector`):** Implementar recorrido de archivos, cálculo de bytes iniciales, lectura de `node_modules` para listar dependencias pesadas y detección de archivos innecesarios.
3. **Fase 3 – Optimizador (`BundleOptimizer`):** Implementar reglas de exclusión de archivos basura y empaquetado a `.zip` (con opción de bundling vía `esbuild`).
4. **Fase 4 – Reportero (`SizeReporter`):** Implementar cálculo de ahorro (bytes y porcentaje), salida formateada en consola y exportación `--json`.
5. **Fase 5 – Integración S3 (`S3Uploader`) y Validación:** Conectar `@aws-sdk/client-s3`, implementar validación `--max-mb` y cerrar pruebas de extremo a extremo.

### Estrategia de Pruebas

* **Fixtures locales (`tests/fixtures/`):** Proyecto simulado con dependencias pequeñas y archivos innecesarios (`README.md`, `*.test.js`, `*.map`) para verificar cálculos deterministas.
* **Pruebas unitarias:** Validación de filtros de exclusión, cálculo de reducción de porcentaje y parseo de banderas CLI.
* **Mocks de S3:** Simulación del cliente S3 para probar subidas exitosas, errores de permisos/red y modo `--no-upload` sin depender de credenciales reales ni generar costos en AWS.
