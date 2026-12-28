import { PDFDocument, PDFName, PDFHexString, PDFString } from 'pdf-lib';
import forge from 'node-forge';
import {
  buildCmsSignedAttributes,
  buildCmsSignedData,
  buildX509TbsCertificate,
  bytesToBase64,
  bytesToHex,
  derToPem,
  finalizeX509Certificate,
  parseX509CertificateDer,
  pemToDer,
} from '../crypto/asn1.js';
import {
  ALGORITHM_REGISTRY,
  isPostQuantumAlgorithm,
  normalizeAlgorithmId,
} from '../crypto/oids.js';
import type { HashAlgorithmName, SigningAlgorithm } from '../crypto/types.js';
import { KeyCustodyService } from './key-custody-service.js';

export interface SignPdfOptions {
  pdfBytes: Uint8Array | Buffer;
  certificatePem: string;
  privateKeyPem: string;
  algorithm?: SigningAlgorithm;
  reason?: string;
  contactInfo?: string;
  location?: string;
  signingTime?: Date;
  tsaTokenBytes?: Uint8Array | Buffer | null;
  /**
   * Optional async callback to dynamically request an RFC 3161 timestamp token
   * over the raw signature value bytes per ETSI EN 319 142 PAdES-T.
   */
  requestTimestamp?: (signatureBytes: Uint8Array) => Promise<Uint8Array | Buffer | null>;
}

export interface PdfSignerResult {
  signedPdfBytes: Uint8Array;
  signedPdfBase64: string;
  documentHash: string;
  signedBytesDigestHex: string;
  hashAlgorithm: HashAlgorithmName;
  algorithm: SigningAlgorithm;
  certificatePem: string;
  byteRange: [number, number, number, number];
  hexSignatureLength: number;
  signatureValueBytes: Uint8Array;
  signatureValueBase64: string;
}

const BYTE_RANGE_PLACEHOLDER = '/ByteRange [ 0 1000000000 1000000000 1000000000 ]';
// 32KB raw (65536 hex) for classical; 128KB raw (262144 hex) for PQC + BeatQuantum TSA tokens & chains
const CLASSICAL_PLACEHOLDER_HEX_LEN = 65536;
const PQC_PLACEHOLDER_HEX_LEN = 262144;

async function digestWithWebCrypto(alg: HashAlgorithmName, data: Uint8Array): Promise<Uint8Array> {
  const hash = await crypto.subtle.digest(alg, new Uint8Array(data));
  return new Uint8Array(hash);
}

/**
 * Modular PDF digital signature engine.
 * Embeds ISO 32000-1 / PAdES / RFC 9882 CMS SignedData detached signatures
 * for ML-DSA-65 (FIPS 204), ML-DSA-44/87, SLH-DSA, ECDSA, and legacy RSA.
 */
export class PdfSignerEngine {
  /**
   * Adds an /AcroForm signature placeholder dictionary to a PDFDocument instance.
   */
  static async addSignaturePlaceholder(
    pdfDoc: PDFDocument,
    options: {
      reason?: string;
      contactInfo?: string;
      signingTime?: Date;
      placeholderHexLength?: number;
      subFilter?: string;
    } = {},
  ): Promise<void> {
    const signingDate = options.signingTime || new Date();
    const placeholderLen = options.placeholderHexLength || CLASSICAL_PLACEHOLDER_HEX_LEN;

    const signatureDict = pdfDoc.context.obj({
      Type: 'Sig',
      Filter: 'Adobe.PPKLite',
      SubFilter: options.subFilter || 'adbe.pkcs7.detached',
      ByteRange: [0, 1000000000, 1000000000, 1000000000],
      Contents: PDFHexString.of('0'.repeat(placeholderLen)),
      Reason: PDFString.of(
        options.reason || 'Cryptographically signed and sealed via graphsign.ink',
      ),
      M: PDFString.fromDate(signingDate),
      ContactInfo: PDFString.of(options.contactInfo || 'https://graphsign.ink/verify'),
    });
    const sigRef = pdfDoc.context.register(signatureDict);

    const firstPage = pdfDoc.getPage(0);
    const widgetDict = pdfDoc.context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      Rect: [0, 0, 0, 0],
      V: sigRef,
      T: PDFString.of('Signature1'),
      F: 4,
      P: firstPage.ref,
    });
    const widgetRef = pdfDoc.context.register(widgetDict);
    firstPage.node.addAnnot(widgetRef);

    const acroForm = pdfDoc.catalog.getOrCreateAcroForm();
    acroForm.dict.set(PDFName.of('SigFlags'), pdfDoc.context.obj(3));
    acroForm.addField(widgetRef);
  }

  /**
   * Ensures an X.509 certificate PEM and private key PEM are valid for the chosen algorithm.
   * Synthesizes a valid self-signed X.509 v3 cert only when legacy stub/incomplete cert PEM is given.
   */
  static async ensureValidCertificateAndKey(
    certificatePem: string,
    privateKeyPem: string,
    requestedAlgorithm?: SigningAlgorithm,
    subjectName = 'graphsign.ink Document Signing',
    keyCustody = new KeyCustodyService(),
  ): Promise<{
    algorithm: SigningAlgorithm;
    certificatePem: string;
    certificateDer: Uint8Array;
    privateKeyPem: string;
  }> {
    let resolvedAlg: SigningAlgorithm =
      (requestedAlgorithm && normalizeAlgorithmId(requestedAlgorithm)) || 'RSA_2048';

    let certDer: Uint8Array | null = null;
    let parsedCertSpkiPem: string | null = null;
    if (certificatePem && certificatePem.includes('BEGIN CERTIFICATE')) {
      try {
        const candidateDer = pemToDer(certificatePem);
        const parsed = parseX509CertificateDer(candidateDer);
        certDer = candidateDer;
        parsedCertSpkiPem = derToPem(parsed.spkiDer, 'PUBLIC KEY');
        if (!requestedAlgorithm) {
          resolvedAlg = parsed.publicKeyAlgorithm;
        }
      } catch {
        certDer = null;
      }
    }

    let effectivePrivPem = privateKeyPem;
    if (!effectivePrivPem || !effectivePrivPem.includes('BEGIN')) {
      const generated = await keyCustody.generateKeyPair(resolvedAlg);
      effectivePrivPem = generated.privateKeyPem;
      certDer = null; // Must match new keypair
    } else if (certDer && parsedCertSpkiPem) {
      // Never embed a certificate whose public key does not match the private signing key
      try {
        const probePayload = new TextEncoder().encode('graphsign-keypair-match-probe');
        const probeSig = await keyCustody.signBytes(resolvedAlg, effectivePrivPem, probePayload);
        const matches = await keyCustody.verifyBytes(
          parsedCertSpkiPem,
          resolvedAlg,
          probePayload,
          probeSig,
        );
        if (!matches) {
          certDer = null;
        }
      } catch {
        certDer = null;
      }
    }

    if (!certDer) {
      // Derive or generate matching X.509 v3 certificate
      let spkiDer: Uint8Array;
      if (isPostQuantumAlgorithm(resolvedAlg)) {
        // Re-derive SPKI from raw/PKCS8 if needed, or generate fresh keypair if incompatible
        try {
          const sigTest = await keyCustody.signBytes(
            resolvedAlg,
            effectivePrivPem,
            new Uint8Array([1, 2, 3]),
          );
          if (!sigTest.length) throw new Error('Invalid key');
        } catch {
          const generated = await keyCustody.generateKeyPair(resolvedAlg);
          effectivePrivPem = generated.privateKeyPem;
        }
      }

      if (resolvedAlg.startsWith('RSA')) {
        try {
          const forgeKey = forge.pki.privateKeyFromPem(effectivePrivPem);
          const pubAsn1 = forge.pki.publicKeyToAsn1(
            forge.pki.setRsaPublicKey(forgeKey.n, forgeKey.e),
          );
          spkiDer = Uint8Array.from(Buffer.from(forge.asn1.toDer(pubAsn1).getBytes(), 'binary'));
        } catch {
          const generated = await keyCustody.generateKeyPair(resolvedAlg);
          effectivePrivPem = generated.privateKeyPem;
          spkiDer = pemToDer(generated.publicKeyPem);
        }
      } else if (isPostQuantumAlgorithm(resolvedAlg)) {
        try {
          const pubPem = keyCustody.derivePublicKeyPem(resolvedAlg, effectivePrivPem);
          spkiDer = pemToDer(pubPem);
        } catch {
          const generated = await keyCustody.generateKeyPair(resolvedAlg);
          effectivePrivPem = generated.privateKeyPem;
          spkiDer = pemToDer(generated.publicKeyPem);
        }
      } else {
        // For ECDSA without matching SPKI, generate a cohesive keypair + X.509 cert
        const generated = await keyCustody.generateKeyPair(resolvedAlg);
        effectivePrivPem = generated.privateKeyPem;
        spkiDer = pemToDer(generated.publicKeyPem);
      }

      const validFrom = new Date();
      const validTo = new Date(validFrom.getTime() + 730 * 24 * 60 * 60 * 1000);
      const serialBytes = crypto.getRandomValues(new Uint8Array(8));
      serialBytes[0] = serialBytes[0]! & 0x7f || 0x01;

      const tbsDer = buildX509TbsCertificate({
        serialNumberBytes: serialBytes,
        signatureAlgorithm: resolvedAlg,
        subject: {
          commonName: subjectName,
          organization: 'graphsign.ink Trusted Infrastructure',
          country: 'US',
        },
        validFrom,
        validTo,
        spkiDer,
        isCa: true,
      });

      const certSig = await keyCustody.signBytes(resolvedAlg, effectivePrivPem, tbsDer);
      certDer = finalizeX509Certificate(tbsDer, resolvedAlg, certSig);
      certificatePem = derToPem(certDer, 'CERTIFICATE');
    }

    return {
      algorithm: resolvedAlg,
      certificatePem,
      certificateDer: certDer,
      privateKeyPem: effectivePrivPem,
    };
  }

  /**
   * Signs a PDF with an embedded CMS SignedData signature + optional RFC 3161 timestamp.
   * Supports ML-DSA-65 (FIPS 204 / RFC 9882), ML-DSA-44/87, SLH-DSA, ECDSA, and legacy RSA.
   */
  static async signPdf(options: SignPdfOptions): Promise<PdfSignerResult> {
    const keyCustody = new KeyCustodyService();
    const { algorithm, certificatePem, certificateDer, privateKeyPem } =
      await this.ensureValidCertificateAndKey(
        options.certificatePem,
        options.privateKeyPem,
        options.algorithm,
        options.reason,
        keyCustody,
      );

    const descriptor = ALGORITHM_REGISTRY[algorithm];
    const hashAlgorithm = descriptor.digestAlgorithm;
    const usePqcLayout = isPostQuantumAlgorithm(algorithm);
    const placeholderHexLength = usePqcLayout
      ? PQC_PLACEHOLDER_HEX_LEN
      : CLASSICAL_PLACEHOLDER_HEX_LEN;

    const inputBuffer = Buffer.isBuffer(options.pdfBytes)
      ? options.pdfBytes
      : Buffer.from(options.pdfBytes);

    let rawBuffer: Buffer;
    if (!inputBuffer.includes(Buffer.from(BYTE_RANGE_PLACEHOLDER, 'latin1'))) {
      const pdfDoc = await PDFDocument.load(inputBuffer);
      await this.addSignaturePlaceholder(pdfDoc, {
        reason: options.reason,
        contactInfo: options.contactInfo,
        signingTime: options.signingTime,
        placeholderHexLength,
        subFilter: usePqcLayout ? 'ETSI.CAdES.detached' : 'adbe.pkcs7.detached',
      });
      const savedBytes = await pdfDoc.save({ useObjectStreams: false });
      rawBuffer = Buffer.from(savedBytes);
    } else {
      rawBuffer = Buffer.from(inputBuffer);
    }

    const byteRangeIdx = rawBuffer.indexOf(Buffer.from(BYTE_RANGE_PLACEHOLDER, 'latin1'));
    if (byteRangeIdx === -1) {
      throw new Error('Failed to find ByteRange placeholder in PDF.');
    }

    const contentsPrefix = '/Contents <';
    const contentsIdx = rawBuffer.indexOf(Buffer.from(contentsPrefix, 'latin1'), byteRangeIdx);
    if (contentsIdx === -1) {
      throw new Error('Failed to find Contents placeholder in PDF.');
    }

    const hexStart = contentsIdx + contentsPrefix.length;
    const hexEnd = rawBuffer.indexOf(Buffer.from('>', 'latin1'), hexStart);
    if (hexEnd === -1) {
      throw new Error('Failed to find closing bracket for Contents placeholder.');
    }
    const availableHexLen = hexEnd - hexStart;

    const range1Start = 0;
    const range1Len = contentsIdx + '/Contents '.length;
    const range2Start = hexEnd + 1;
    const range2Len = rawBuffer.length - range2Start;

    const actualByteRange: [number, number, number, number] = [
      range1Start,
      range1Len,
      range2Start,
      range2Len,
    ];

    const formattedRangeStr = `/ByteRange [ ${actualByteRange.join(' ')} ]`;
    if (formattedRangeStr.length > BYTE_RANGE_PLACEHOLDER.length) {
      throw new Error('Formatted ByteRange exceeds reserved placeholder length.');
    }
    const paddedRangeStr = formattedRangeStr.padEnd(BYTE_RANGE_PLACEHOLDER.length, ' ');
    rawBuffer.write(paddedRangeStr, byteRangeIdx, 'latin1');

    const signedDataBuffer = Buffer.concat([
      rawBuffer.subarray(range1Start, range1Start + range1Len),
      rawBuffer.subarray(range2Start, range2Start + range2Len),
    ]);

    const messageDigestBytes = await digestWithWebCrypto(
      hashAlgorithm,
      new Uint8Array(signedDataBuffer),
    );
    const certSha256Bytes = await digestWithWebCrypto('SHA-256', certificateDer);
    const signingDate = options.signingTime || new Date();

    const { signedAttrsImplicitDer, signedAttrsSetDer } = buildCmsSignedAttributes({
      messageDigest: messageDigestBytes,
      signingTime: signingDate,
      certSha256: certSha256Bytes,
    });

    // Cryptographic signature over DER SET OF SignedAttributes (RFC 5652 / RFC 9882)
    const signatureValueBytes = await keyCustody.signBytes(
      algorithm,
      privateKeyPem,
      signedAttrsSetDer,
      { hashAlgorithm },
    );

    // Timestamp the actual digital signature value bytes (ETSI EN 319 142 PAdES-T)
    let tsaTokenBytes: Uint8Array | null = options.tsaTokenBytes
      ? new Uint8Array(options.tsaTokenBytes)
      : null;

    if (options.requestTimestamp && signatureValueBytes.length > 0) {
      try {
        const dynamicToken = await options.requestTimestamp(signatureValueBytes);
        if (dynamicToken) {
          tsaTokenBytes = new Uint8Array(dynamicToken);
        }
      } catch (tsaErr) {
        console.warn(
          '[PDF_SIGNER] Failed requesting dynamic RFC 3161 timestamp for signature value:',
          (tsaErr as Error).message,
        );
      }
    }

    const cmsDer = buildCmsSignedData({
      digestAlgorithm: hashAlgorithm,
      signatureAlgorithm: algorithm,
      signerCertDer: certificateDer,
      signedAttrsImplicitDer,
      signatureBytes: signatureValueBytes,
      timestampTokenDer: tsaTokenBytes,
    });

    const hexSignature = bytesToHex(cmsDer);
    if (hexSignature.length > availableHexLen) {
      throw new Error(
        `Generated signature (${hexSignature.length} hex chars) exceeds placeholder length (${availableHexLen}).`,
      );
    }

    const paddedHex = hexSignature.padEnd(availableHexLen, '0');
    rawBuffer.write(paddedHex, hexStart, 'latin1');

    const finalBytes = new Uint8Array(rawBuffer);
    const finalDocumentHash = bytesToHex(await digestWithWebCrypto('SHA-256', finalBytes));

    return {
      signedPdfBytes: finalBytes,
      signedPdfBase64: bytesToBase64(finalBytes),
      documentHash: finalDocumentHash,
      signedBytesDigestHex: bytesToHex(messageDigestBytes),
      hashAlgorithm,
      algorithm,
      certificatePem,
      byteRange: actualByteRange,
      hexSignatureLength: hexSignature.length,
      signatureValueBytes,
      signatureValueBase64: bytesToBase64(signatureValueBytes),
    };
  }
}
