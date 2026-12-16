'use strict';

/**
 * captureFixtures.js — controlled camera files for capture-time tests: a small TIFF-structured RAW (DNG) or a
 * JPEG, tagged with exactly the capture tags a case needs (DateTimeOriginal, SubSecTimeOriginal,
 * OffsetTimeOriginal, CreateDate, Make/Model/serial), and an explicit filesystem modification time that is
 * deliberately NOT the capture time. Written with the bundled ExifTool. Test-only.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');

async function createFixtureMaker(workDir) {
  const sharp = require(path.join(ROOT, 'node_modules', 'sharp'));
  const { ExifTool } = require(path.join(ROOT, 'node_modules', 'exiftool-vendored'));
  const et = new ExifTool({ maxProcs: 2, taskTimeoutMillis: 30000 });
  const tdir = path.join(workDir, '.tpl');
  await fsp.mkdir(tdir, { recursive: true });
  const tpl = {};
  async function template(kind) {
    if (tpl[kind]) return tpl[kind];
    const w = 320, h = 240;
    const img = sharp(crypto.randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } });
    const f = path.join(tdir, kind === 'raw' ? 't.dng' : 't.jpg');
    if (kind === 'raw') await img.tiff({ compression: 'none' }).toFile(f); else await img.jpeg({ quality: 80 }).toFile(f);
    await et.write(f, { Make: 'Canon', Model: 'Canon EOS R5', ...(kind === 'raw' ? { DNGVersion: '1.4.0.0' } : {}) }, { writeArgs: ['-overwrite_original'] });
    tpl[kind] = f;
    return f;
  }
  /**
   * @param {string} file  destination path (extension decides RAW vs JPEG: .dng/.cr2/.cr3 → TIFF-structured RAW)
   * @param {{ dto?: string, subsec?: string, offset?: string, createDate?: string, serial?: string, model?: string,
   *           mtime?: Date, noDto?: boolean }} tags  dates as 'YYYY:MM:DD HH:MM:SS'
   */
  async function make(file, tags = {}) {
    const ext = path.extname(file).toLowerCase();
    const kind = ext === '.jpg' || ext === '.jpeg' ? 'jpg' : 'raw';
    await fsp.mkdir(path.dirname(file), { recursive: true });
    // Work on a .dng/.jpg name (ExifTool writes by real format), then rename to the requested name.
    const work = path.join(tdir, `w-${crypto.randomBytes(6).toString('hex')}${kind === 'raw' ? '.dng' : '.jpg'}`);
    await fsp.copyFile(await template(kind), work);
    const t = {};
    if (tags.dto) t.DateTimeOriginal = tags.dto;
    if (tags.subsec) t.SubSecTimeOriginal = tags.subsec;
    if (tags.offset) t.OffsetTimeOriginal = tags.offset;
    if (tags.createDate) t.CreateDate = tags.createDate;
    if (tags.serial) t['ExifIFD:SerialNumber'] = tags.serial;
    if (tags.model) t.Model = tags.model;
    if (Object.keys(t).length) await et.write(work, t, { writeArgs: ['-overwrite_original'] });
    // a unique trailer so no two files are byte-identical
    await fsp.appendFile(work, crypto.randomBytes(16));
    await fsp.rename(work, file);
    if (tags.mtime) await fsp.utimes(file, tags.mtime, tags.mtime);
    return file;
  }
  return { make, end: () => et.end() };
}

module.exports = { createFixtureMaker };
