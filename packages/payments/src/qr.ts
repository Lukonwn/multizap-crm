import QRCode from 'qrcode';

/**
 * QR Code do PIX gerado a partir do "copia e cola" (pix.code). O campo base64 da AmploPay está
 * depreciado e vem vazio; a imagem do provedor é só um link externo.
 */
export function pixQrPng(code: string, width = 512): Promise<Buffer> {
  return QRCode.toBuffer(code, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width });
}

export function pixQrDataUrl(code: string, width = 320): Promise<string> {
  return QRCode.toDataURL(code, { errorCorrectionLevel: 'M', margin: 2, width });
}
