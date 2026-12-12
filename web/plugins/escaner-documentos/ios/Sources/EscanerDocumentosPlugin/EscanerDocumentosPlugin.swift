import AVFoundation
import Capacitor
import CoreImage
import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import Vision
import VisionKit

/// Escáner de documentos de Mezquita PDF.
///
/// - `escanear`: el escáner del sistema (el mismo de Notas y Archivos). Detecta los bordes, endereza
///   la hoja, dispara solo y deja repetir, recortar, girar y elegir el filtro de cada página.
/// - `desdeFotos`: fotos que ya están en el carrete. Busca la hoja en cada foto y la endereza.
/// - `reconocerTexto`: texto de una página (Vision, en el dispositivo) para que el PDF se pueda
///   buscar y copiar.
///
/// Las páginas se guardan como JPEG (lado mayor ≤ 2200 px, unos 190 ppp en A4) en una carpeta
/// temporal; la parte web las lee con `Capacitor.convertFileSrc`.
@objc(EscanerDocumentosPlugin)
public class EscanerDocumentosPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "EscanerDocumentosPlugin"
    public let jsName = "EscanerDocumentos"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "disponible", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "escanear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "desdeFotos", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reconocerTexto", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "abrirAjustes", returnType: CAPPluginReturnPromise),
    ]

    private static let ladoMaximo: CGFloat = 2200
    private static let calidadJPEG: CGFloat = 0.78
    private static let maxFotos = 30

    private var llamadaPendiente: CAPPluginCall?
    private let cola = DispatchQueue(label: "es.mezquitapdf.escaner", qos: .userInitiated)
    private let contextoCI = CIContext(options: [.useSoftwareRenderer: false])

    // MARK: - Métodos

    @objc func disponible(_ call: CAPPluginCall) {
        call.resolve(["camara": VNDocumentCameraViewController.isSupported])
    }

    @objc func escanear(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard VNDocumentCameraViewController.isSupported else {
                call.reject("Este dispositivo no puede escanear con la cámara.", "NO_DISPONIBLE")
                return
            }
            guard self.llamadaPendiente == nil else {
                call.reject("Ya hay un escaneo en curso.", "OCUPADO")
                return
            }
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized:
                self.presentarCamara(call)
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { permitido in
                    DispatchQueue.main.async {
                        if permitido {
                            self.presentarCamara(call)
                        } else {
                            call.reject("Sin permiso para usar la cámara.", "SIN_PERMISO")
                        }
                    }
                }
            default:
                call.reject("Sin permiso para usar la cámara.", "SIN_PERMISO")
            }
        }
    }

    @objc func desdeFotos(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard self.llamadaPendiente == nil else {
                call.reject("Ya hay un escaneo en curso.", "OCUPADO")
                return
            }
            var configuracion = PHPickerConfiguration()
            configuracion.filter = .images
            configuracion.selectionLimit = Self.maxFotos
            configuracion.selection = .ordered
            let selector = PHPickerViewController(configuration: configuracion)
            selector.delegate = self
            self.llamadaPendiente = call
            guard let vista = self.bridge?.viewController else {
                self.llamadaPendiente = nil
                call.reject("No se puede mostrar el selector de fotos.")
                return
            }
            vista.present(selector, animated: true)
        }
    }

    @objc func reconocerTexto(_ call: CAPPluginCall) {
        guard let base64 = call.getString("datos"), let datos = Data(base64Encoded: base64) else {
            call.reject("Falta la imagen.")
            return
        }
        cola.async {
            guard let fuente = CGImageSourceCreateWithData(datos as CFData, nil),
                  let imagen = CGImageSourceCreateImageAtIndex(fuente, 0, nil) else {
                call.reject("La imagen no es válida.")
                return
            }
            call.resolve(["lineas": self.lineasDeTexto(imagen)])
        }
    }

    @objc func abrirAjustes(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let url = URL(string: UIApplication.openSettingsURLString) {
                UIApplication.shared.open(url)
            }
            call.resolve()
        }
    }

    // MARK: - Cámara

    private func presentarCamara(_ call: CAPPluginCall) {
        guard let vista = bridge?.viewController else {
            call.reject("No se puede abrir la cámara.")
            return
        }
        llamadaPendiente = call
        let camara = VNDocumentCameraViewController()
        camara.delegate = self
        camara.modalPresentationStyle = .fullScreen
        vista.present(camara, animated: true)
    }

    // MARK: - Páginas

    /// Carpeta temporal de las páginas. Se vacía al empezar cada escaneo: para entonces la parte
    /// web ya ha leído las anteriores.
    private func carpetaNueva() -> URL {
        let carpeta = FileManager.default.temporaryDirectory.appendingPathComponent("Escaneos", isDirectory: true)
        try? FileManager.default.removeItem(at: carpeta)
        try? FileManager.default.createDirectory(at: carpeta, withIntermediateDirectories: true)
        return carpeta
    }

    /// Reduce la imagen (aplicando su orientación) y la guarda como JPEG.
    private func guardarPagina(_ imagen: UIImage, en carpeta: URL) -> [String: Any]? {
        guard let reducida = reducir(imagen) else { return nil }
        let destino = carpeta.appendingPathComponent("\(UUID().uuidString).jpg")
        guard let datos = UIImage(cgImage: reducida).jpegData(compressionQuality: Self.calidadJPEG),
              (try? datos.write(to: destino)) != nil else { return nil }
        return ["ruta": destino.path, "ancho": reducida.width, "alto": reducida.height]
    }

    private func reducir(_ imagen: UIImage) -> CGImage? {
        let ancho = imagen.size.width * imagen.scale, alto = imagen.size.height * imagen.scale
        guard ancho >= 1, alto >= 1 else { return nil }
        let factor = min(1, Self.ladoMaximo / max(ancho, alto))
        let tam = CGSize(width: max(1, (ancho * factor).rounded()), height: max(1, (alto * factor).rounded()))
        let formato = UIGraphicsImageRendererFormat()
        formato.scale = 1
        formato.opaque = true
        return UIGraphicsImageRenderer(size: tam, format: formato).image { contexto in
            UIColor.white.setFill()
            contexto.fill(CGRect(origin: .zero, size: tam))
            imagen.draw(in: CGRect(origin: .zero, size: tam))
        }.cgImage
    }

    /// Imagen de un archivo de Fotos ya girada según su EXIF y reducida (sin cargarla entera).
    private func imagenDeArchivo(_ url: URL) -> CGImage? {
        guard let fuente = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let opciones: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: Int(Self.ladoMaximo * 1.4),
        ]
        return CGImageSourceCreateThumbnailAtIndex(fuente, 0, opciones as CFDictionary)
    }

    /// Busca la hoja en una foto y la endereza. Si no la encuentra con claridad, deja la foto entera.
    private func recortarDocumento(_ imagen: CGImage) -> CGImage {
        guard let hoja = esquinasDeLaHoja(imagen) else {
            NSLog("[Escaner] No se ha encontrado la hoja en la foto: se deja entera")
            return imagen
        }
        let w = CGFloat(imagen.width), h = CGFloat(imagen.height)
        // Las esquinas se acercan un poco al centro para no arrastrar un hilo del fondo en el borde.
        // Vision y Core Image miden desde abajo a la izquierda: se pasan sin darles la vuelta.
        let cx = (hoja.topLeft.x + hoja.topRight.x + hoja.bottomRight.x + hoja.bottomLeft.x) / 4
        let cy = (hoja.topLeft.y + hoja.topRight.y + hoja.bottomRight.y + hoja.bottomLeft.y) / 4
        let punto = { (p: CGPoint) in CIVector(x: (p.x + (cx - p.x) * 0.012) * w, y: (p.y + (cy - p.y) * 0.012) * h) }
        guard let filtro = CIFilter(name: "CIPerspectiveCorrection") else { return imagen }
        filtro.setValue(CIImage(cgImage: imagen), forKey: kCIInputImageKey)
        filtro.setValue(punto(hoja.topLeft), forKey: "inputTopLeft")
        filtro.setValue(punto(hoja.topRight), forKey: "inputTopRight")
        filtro.setValue(punto(hoja.bottomRight), forKey: "inputBottomRight")
        filtro.setValue(punto(hoja.bottomLeft), forKey: "inputBottomLeft")
        guard let salida = filtro.outputImage,
              let recortada = contextoCI.createCGImage(salida, from: salida.extent.integral) else { return imagen }
        return recortada
    }

    /// Esquinas de la hoja: la segmentación de documentos de Vision la encuentra y, si hay un
    /// rectángulo que coincide con ella, se usan sus esquinas, que son más precisas. Si la
    /// segmentación no está disponible (simulador), vale el rectángulo más grande.
    private func esquinasDeLaHoja(_ imagen: CGImage) -> VNRectangleObservation? {
        let manejador = VNImageRequestHandler(cgImage: imagen, options: [:])
        let segmentacion = VNDetectDocumentSegmentationRequest()
        let rectangulos = VNDetectRectanglesRequest()
        rectangulos.maximumObservations = 6
        rectangulos.minimumConfidence = 0.6
        rectangulos.minimumAspectRatio = 0.2
        rectangulos.maximumAspectRatio = 1
        rectangulos.quadratureTolerance = 35
        rectangulos.minimumSize = 0.3
        // Por separado: si una falla, la otra sigue valiendo.
        #if targetEnvironment(simulator)
        // En el simulador la segmentación no usa el motor neuronal y devuelve franjas sin sentido
        // con confianza alta; allí solo vale el detector de rectángulos.
        #else
        do { try manejador.perform([segmentacion]) } catch { NSLog("[Escaner] Segmentación no disponible: \(error.localizedDescription)") }
        #endif
        do { try manejador.perform([rectangulos]) } catch { NSLog("[Escaner] Rectángulos no disponibles: \(error.localizedDescription)") }
        // Un trocito no es la hoja; casi toda la foto, tampoco merece la pena enderezarla.
        let w = CGFloat(imagen.width), h = CGFloat(imagen.height)
        let valida = { (r: VNRectangleObservation) in
            (0.12...0.97).contains(Self.area(r)) && Self.proporcion(r, ancho: w, alto: h) >= 0.15
        }
        let candidatos = (rectangulos.results ?? []).filter(valida)
        if let hoja = segmentacion.results?.first(where: { $0.confidence >= 0.5 && valida($0) }) {
            let parecido = candidatos.min { Self.distancia($0, hoja) < Self.distancia($1, hoja) }
            if let parecido, Self.distancia(parecido, hoja) < 0.05 { return parecido }
            return hoja
        }
        // Sin segmentación (simulador, o no ha visto ninguna hoja): solo un rectángulo muy claro,
        // grande y con forma de hoja; si no, la foto se queda entera.
        return candidatos
            .filter { $0.confidence >= 0.9 && Self.area($0) >= 0.25 && Self.proporcion($0, ancho: w, alto: h) >= 0.35 }
            .max { Self.area($0) < Self.area($1) }
    }

    /// Lado corto entre lado largo de la hoja, en píxeles.
    private static func proporcion(_ r: VNRectangleObservation, ancho w: CGFloat, alto h: CGFloat) -> CGFloat {
        let d = { (p: CGPoint, q: CGPoint) in hypot((p.x - q.x) * w, (p.y - q.y) * h) }
        let ancho = (d(r.topLeft, r.topRight) + d(r.bottomLeft, r.bottomRight)) / 2
        let alto = (d(r.topLeft, r.bottomLeft) + d(r.topRight, r.bottomRight)) / 2
        guard max(ancho, alto) > 0 else { return 0 }
        return min(ancho, alto) / max(ancho, alto)
    }

    private static func area(_ r: VNRectangleObservation) -> CGFloat {
        let esquinas = [r.topLeft, r.topRight, r.bottomRight, r.bottomLeft]
        var doble: CGFloat = 0
        for i in 0..<4 {
            let a = esquinas[i], b = esquinas[(i + 1) % 4]
            doble += a.x * b.y - b.x * a.y
        }
        return abs(doble) / 2
    }

    /// La mayor distancia entre esquinas correspondientes (en proporción a la foto).
    private static func distancia(_ a: VNRectangleObservation, _ b: VNRectangleObservation) -> CGFloat {
        let d = { (p: CGPoint, q: CGPoint) in hypot(p.x - q.x, p.y - q.y) }
        return max(d(a.topLeft, b.topLeft), d(a.topRight, b.topRight), d(a.bottomRight, b.bottomRight), d(a.bottomLeft, b.bottomLeft))
    }

    // MARK: - Texto

    private func lineasDeTexto(_ imagen: CGImage) -> [[String: Any]] {
        let peticion = VNRecognizeTextRequest()
        peticion.recognitionLevel = .accurate
        peticion.usesLanguageCorrection = true
        let preferidos = ["es-ES", "en-US"]
        if let admitidos = try? peticion.supportedRecognitionLanguages() {
            let idiomas = preferidos.filter { admitidos.contains($0) }
            if !idiomas.isEmpty { peticion.recognitionLanguages = idiomas }
        }
        let manejador = VNImageRequestHandler(cgImage: imagen, options: [:])
        guard (try? manejador.perform([peticion])) != nil else { return [] }
        var lineas: [[String: Any]] = []
        for observacion in peticion.results ?? [] {
            guard let candidato = observacion.topCandidates(1).first else { continue }
            let texto = candidato.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !texto.isEmpty else { continue }
            // Caja normalizada (0…1) con el origen abajo a la izquierda, como en PDF.
            let caja = observacion.boundingBox
            lineas.append(["t": texto, "x": caja.minX, "y": caja.minY, "w": caja.width, "h": caja.height])
        }
        return lineas
    }
}

// MARK: - Escáner del sistema

extension EscanerDocumentosPlugin: VNDocumentCameraViewControllerDelegate {
    public func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
        let call = llamadaPendiente
        llamadaPendiente = nil
        notifyListeners("procesando", data: ["total": scan.pageCount])
        controller.dismiss(animated: true)
        cola.async {
            let carpeta = self.carpetaNueva()
            var paginas: [[String: Any]] = []
            for i in 0..<scan.pageCount {
                autoreleasepool {
                    // imageOfPage ya viene recortada, enderezada y con el filtro elegido.
                    if let pagina = self.guardarPagina(scan.imageOfPage(at: i), en: carpeta) {
                        paginas.append(pagina)
                    }
                }
            }
            call?.resolve(["paginas": paginas])
        }
    }

    public func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
        controller.dismiss(animated: true)
        llamadaPendiente?.resolve(["paginas": []])
        llamadaPendiente = nil
    }

    public func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: Error) {
        controller.dismiss(animated: true)
        llamadaPendiente?.reject("No se pudo escanear: \(error.localizedDescription)")
        llamadaPendiente = nil
    }
}

// MARK: - Fotos

extension EscanerDocumentosPlugin: PHPickerViewControllerDelegate {
    public func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        let call = llamadaPendiente
        llamadaPendiente = nil
        guard let call else { return }
        guard !results.isEmpty else {
            call.resolve(["paginas": []])
            return
        }
        notifyListeners("procesando", data: ["total": results.count])
        let carpeta = carpetaNueva()
        // Cada foto se copia a la carpeta temporal (el archivo que da iOS solo vale dentro del aviso).
        var copias = [URL?](repeating: nil, count: results.count)
        let cerrojo = NSLock()
        let grupo = DispatchGroup()
        for (i, resultado) in results.enumerated() {
            grupo.enter()
            resultado.itemProvider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
                defer { grupo.leave() }
                guard let url else { return }
                let copia = carpeta.appendingPathComponent("foto-\(i)-\(UUID().uuidString).\(url.pathExtension.isEmpty ? "img" : url.pathExtension)")
                if (try? FileManager.default.copyItem(at: url, to: copia)) != nil {
                    cerrojo.lock()
                    copias[i] = copia
                    cerrojo.unlock()
                }
            }
        }
        grupo.notify(queue: cola) {
            var paginas: [[String: Any]] = []
            var fallidas = 0
            for copia in copias {
                autoreleasepool {
                    guard let copia, let imagen = self.imagenDeArchivo(copia),
                          let pagina = self.guardarPagina(UIImage(cgImage: self.recortarDocumento(imagen)), en: carpeta) else {
                        fallidas += 1
                        return
                    }
                    paginas.append(pagina)
                    try? FileManager.default.removeItem(at: copia)
                }
            }
            call.resolve(["paginas": paginas, "fallidas": fallidas])
        }
    }
}
