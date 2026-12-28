import { describe, it, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { KeyCustodyService } from '../services/key-custody-service.js';
import { PdfSignerEngine } from '../services/pdf-signer-engine.js';
import { VerificationService } from '../services/verification-service.js';
import { pemToDer } from './asn1.js';

describe('PQC Performance & Cloudflare Workers Budget Tests', () => {
  const keyCustody = new KeyCustodyService();

  it('measures ML-DSA-65 keygen, sign, verify timings, sizes, and stays within Cloudflare Workers CPU budget', async () => {
    const t0 = performance.now();
    const kp = await keyCustody.generateKeyPair('ML_DSA_65');
    const keygenMs = performance.now() - t0;

    const payload = new TextEncoder().encode('Benchmarked PDF digest/attributes payload');

    const t1 = performance.now();
    const sig = await keyCustody.signBytes('ML_DSA_65', kp.privateKeyPem, payload);
    const signMs = performance.now() - t1;

    const t2 = performance.now();
    const valid = await keyCustody.verifyBytes(kp.publicKeyPem, 'ML_DSA_65', payload, sig);
    const verifyMs = performance.now() - t2;

    expect(valid).toBe(true);

    const spkiDerBytes = pemToDer(kp.publicKeyPem).length;
    expect(spkiDerBytes).toBeGreaterThanOrEqual(1952);
    expect(sig.length).toBe(3309);

    // End-to-end PDF sign + verify CPU check
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]).drawText('Performance Benchmark Contract', { x: 50, y: 700 });
    const basePdf = await doc.save();

    const tPdfSignStart = performance.now();
    const signedPdf = await PdfSignerEngine.signPdf({
      pdfBytes: basePdf,
      certificatePem: '',
      privateKeyPem: kp.privateKeyPem,
      algorithm: 'ML_DSA_65',
    });
    const pdfSignMs = performance.now() - tPdfSignStart;

    const verifier = new VerificationService({} as any, keyCustody, undefined, undefined, {
      configured: false,
    } as any);
    const tPdfVerifyStart = performance.now();
    const report = await verifier.verifyOffline(signedPdf.signedPdfBytes);
    const pdfVerifyMs = performance.now() - tPdfVerifyStart;

    expect(report.isValid).toBe(true);

    // Record DB overhead metrics
    const sealRowOverheadBytes =
      Buffer.byteLength(kp.publicKeyPem, 'utf8') +
      Buffer.byteLength(signedPdf.signatureValueBase64, 'utf8');

    console.info(
      JSON.stringify({
        benchmark: 'ML-DSA-65',
        keygenMs: Number(keygenMs.toFixed(2)),
        signMs: Number(signMs.toFixed(2)),
        verifyMs: Number(verifyMs.toFixed(2)),
        pdfSignMs: Number(pdfSignMs.toFixed(2)),
        pdfVerifyMs: Number(pdfVerifyMs.toFixed(2)),
        spkiPublicKeyBytes: spkiDerBytes,
        signatureBytes: sig.length,
        signedPdfBytes: signedPdf.signedPdfBytes.length,
        dbSealRowOverheadBytes: sealRowOverheadBytes,
      }),
    );

    // Assert operations complete well within Cloudflare Workers Paid plan 30s CPU / sub-1s latency budget
    expect(keygenMs).toBeLessThan(1000);
    expect(signMs).toBeLessThan(1000);
    expect(verifyMs).toBeLessThan(1000);
    expect(pdfSignMs).toBeLessThan(2000);
    expect(pdfVerifyMs).toBeLessThan(2000);
    expect(sealRowOverheadBytes).toBeLessThan(16384);
  });
});
