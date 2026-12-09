const express = require('express');
const service = require('../services/setLibrarySyncService');
const { syncAuth, queryAuth } = require('../middlewares/auth');
const { asyncHandler } = require('../middlewares/errorHandler');
const {
  parseContentRange
} = require('../controllers/curatedLibraryController');
const router = express.Router();

const handle = (fn) =>
  asyncHandler(async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (!error.status && !error.code) throw error;
      const status =
        error.status ||
        (error.code === 'OFFSET_MISMATCH'
          ? 409
          : error.code === 'ENOENT'
            ? 404
            : error.code === 'ENOSPC'
              ? 507
              : 400);
      res.status(status).json({
        success: false,
        error: error.message,
        data: { uploadedBytes: error.uploadedBytes }
      });
    }
  });
router.post(
  '/pull',
  syncAuth,
  handle(async (req, res) => {
    res.json({
      success: true,
      supportsAnalysisLocks: true,
      data: await service.pull(req.userKey, req.body.supportsAnalysisLocks === true),
      quotaBytes: service.quotaBytes()
    });
  })
);
router.post(
  '/push',
  syncAuth,
  handle(async (req, res) => {
    res.json({
      success: true,
      supportsAnalysisLocks: true,
      data: await service.push(req.userKey, req.body)
    });
  })
);
router.post(
  '/blob/begin',
  syncAuth,
  handle(async (req, res) => {
    res.json({
      success: true,
      data: await service.beginBlob(req.userKey, req.body.sha256, req.body.size)
    });
  })
);
router.put(
  '/blob/:sha256',
  queryAuth,
  handle(async (req, res) => {
    const range = parseContentRange(req.headers['content-range']);
    const size = Number(req.query.size);
    if (
      !range ||
      range.total !== size ||
      Number(req.headers['content-length']) !== range.end - range.start + 1 ||
      range.end - range.start + 1 > 8 * 1024 * 1024
    ) {
      return res
        .status(400)
        .json({ success: false, error: 'SET_SYNC_INVALID_RANGE' });
    }
    res.json({
      success: true,
      data: await service.appendBlob(
        req.userKey,
        req.params.sha256,
        size,
        range.start,
        req
      )
    });
  })
);
router.get(
  '/blob/:sha256',
  queryAuth,
  handle(async (req, res) => {
    const stat = await service.readable(req.userKey, req.params.sha256);
    let start = 0;
    let end = stat.size - 1;
    if (req.headers.range) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
      start = range ? Number(range[1]) : -1;
      end = range?.[2] ? Number(range[2]) : end;
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        start >= stat.size ||
        end < start ||
        end >= stat.size
      ) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        return res.sendStatus(416);
      }
      res
        .status(206)
        .setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', end - start + 1);
    const stream = service.blobStore.createBlobReadStream(req.params.sha256, {
      start,
      end
    });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  })
);
module.exports = router;
