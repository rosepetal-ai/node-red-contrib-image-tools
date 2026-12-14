/**
 * Node-RED logic for cropBB (Crop Bounding Boxes)
 * Extracts image crops from bounding box detection results.
 * Axis-aligned boxes are cut straight out of the image; oriented boxes (OBB)
 * are straightened, so every crop is an upright rectangle.
 * @author Rosepetal
 */
const { performance } = require('perf_hooks');
const CppProcessor = require('../../lib/cpp-bridge.js');
const InfTx = require('../../lib/inference-transform.js');
const OBB = require('../../lib/oriented-box.js');

module.exports = function (RED) {
  const NodeUtils = require('../../lib/node-utils.js')(RED);

  function CropBBNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.on('input', async (msg, send, done) => {
      /* Output path - captured early for error passthrough */
      const outputPath = config.outputPath || 'payload';

      try {
        const t0 = performance.now();
        node.status({});

        /* Input/Output paths */
        const imageInputPath = config.imageInputPath || 'images';
        const bboxInputPath = config.bboxInputPath || 'default';

        /* Configuration */
        const outputFormat = config.outputFormat || 'raw';
        const outputQuality = parseInt(config.outputQuality) || 90;
        const pngOptimize = config.pngOptimize || false;
        const useSharpWebp = outputFormat === 'webp' && NodeUtils.hasAdvancedWebpOptions(config);
        const cppFormat = useSharpWebp ? 'raw' : outputFormat;
        const minConfidence = NodeUtils.resolveDimension(node, config.minConfidenceType, config.minConfidence, msg) || 0.5;
        /* How the upright crop of a rotated box is oriented (see lib/oriented-box.js) */
        const obbOrientation = OBB.ORIENTATIONS.includes(config.obbOrientation) ? config.obbOrientation : 'nearest';

        /* Get input data */
        const { value: imageData, error: imageErr } =
          NodeUtils.safeGetMessageProperty(msg, imageInputPath);
        if (imageErr) {
          return NodeUtils.handleValidationErrorWithPassthrough(
            node,
            {
              message: `Invalid imageInputPath "${imageInputPath}": ${imageErr.message}`,
              hint: `Ensure "${imageInputPath}" exists on msg and contains an image (or array of images).`,
              details: { imageInputPath, bboxInputPath, outputPath }
            },
            msg,
            send,
            done,
            { originalPayload: [], outputPath, outputType: 'empty-array' }
          );
        }

        const { value: bboxData, error: bboxErr } =
          NodeUtils.safeGetMessageProperty(msg, bboxInputPath);
        if (bboxErr) {
          return NodeUtils.handleValidationErrorWithPassthrough(
            node,
            {
              message: `Invalid bboxInputPath "${bboxInputPath}": ${bboxErr.message}`,
              hint: `Ensure "${bboxInputPath}" exists on msg and contains a detection array (raw_boxes/confidence/tag).`,
              details: { imageInputPath, bboxInputPath, outputPath }
            },
            msg,
            send,
            done,
            { originalPayload: [], outputPath, outputType: 'empty-array' }
          );
        }

        if (!imageData) {
          return NodeUtils.handleValidationErrorWithPassthrough(
            node, `No image data found at ${imageInputPath}`, msg, send, done,
            { originalPayload: [], outputPath, outputType: 'empty-array' }
          );
        }

        if (!bboxData) {
          return NodeUtils.handleValidationErrorWithPassthrough(
            node, `No bounding box data found at ${bboxInputPath}`, msg, send, done,
            { originalPayload: [], outputPath, outputType: 'empty-array' }
          );
        }

        /* Handle single image vs array */
        const images = Array.isArray(imageData) ? imageData : [imageData];
        
        // The bboxData should be an array of detection objects
        if (!bboxData || !Array.isArray(bboxData)) {
          return NodeUtils.handleValidationErrorWithPassthrough(
            node, `Invalid bounding box data structure. Expected array at ${bboxInputPath}`, msg, send, done,
            { originalPayload: [], outputPath, outputType: 'empty-array' }
          );
        }
        
        const detections = bboxData;

        // Validate input images
        if (Array.isArray(imageData)) {
          if (!NodeUtils.validateListImage(imageData, node)) {
            return NodeUtils.handleValidationErrorWithPassthrough(
              node, 'Invalid image list structure', msg, send, done,
              { originalPayload: [], outputPath, outputType: 'empty-array' }
            );
          }
        } else {
          if (!NodeUtils.validateSingleImage(imageData, node)) {
            return NodeUtils.handleValidationErrorWithPassthrough(
              node, 'Invalid image structure', msg, send, done,
              { originalPayload: [], outputPath, outputType: 'empty-array' }
            );
          }
        }

        /* Process each image with the detections */
        const allCrops = [];
        let totalConvertMs = 0, totalTaskMs = 0, totalEncodeMs = 0;

        // For now, assume single image with all detections
        // In the future, could handle multiple images with detection arrays
        const image = images[0]; // Use first image

        // cropBB needs image dimensions to convert normalized boxes -> pixels.
        if (!image || typeof image.width !== 'number' || typeof image.height !== 'number') {
          return NodeUtils.handleValidationErrorWithPassthrough(
            node,
            {
              message: 'cropBB requires raw images with width/height metadata',
              hint: `Use the "image-in" node (raw output) before cropBB, or pass raw image objects instead of encoded Buffers.`,
              details: { imageInputPath, bboxInputPath, outputPath }
            },
            msg,
            send,
            done,
            { originalPayload: [], outputPath, outputType: 'empty-array' }
          );
        }
        
        /* Filter detections by confidence and extract bounding boxes */
        const validBboxes = [];
        for (const detection of detections) {
          const bbox = parseSingleDetection(detection, minConfidence, image, node, obbOrientation);
          if (bbox) {
            validBboxes.push(bbox);
          }
        }
        
        if (validBboxes.length === 0) {
          node.warn(`No valid bounding boxes found with confidence >= ${minConfidence}`);
          RED.util.setMessageProperty(msg, outputPath, []);
          const elapsed = performance.now() - t0;
          NodeUtils.recordPerformanceMetrics(node, msg, {
            convertMs: 0,
            encodeMs: 0,
            taskMs: 0
          }, elapsed);
          send(msg);
          if (done) done();
          return;
        }

        /* Create crop jobs for all valid bounding boxes */
        const cropJobs = validBboxes.map(bbox => {
          // Convert bbox coordinates to crop parameters
          const { x, y, width, height, label, confidence, originalBbox } = bbox;

          // A rotated box is resampled into an upright rectangle (angle 0);
          // an axis-aligned one is a plain region of the image.
          const job = bbox.rotated
            ? CppProcessor.cropRotated(image, bbox.cx, bbox.cy, width, height, bbox.angle, cppFormat, outputQuality, pngOptimize)
            : CppProcessor.crop(image, x, y, width, height, false, cppFormat, outputQuality, pngOptimize);

          return job
            .then(result => ({
              ...result.image,           // Spread image properties (data, width, height, channels, colorSpace, dtype)
              tag: label,                // Add tag metadata directly
              confidence: confidence,    // Add confidence metadata directly
              bbox: originalBbox,        // Add bbox metadata directly
              timing: result.timing
            }));
        });

        /* Execute all crops in parallel */
        const cropResults = await Promise.all(cropJobs);

        /* Accumulate results and timing */
        cropResults.forEach(result => {
          // Extract timing before pushing to output
          totalConvertMs += result.timing?.convertMs ?? 0;
          totalTaskMs += result.timing?.taskMs ?? 0;
          totalEncodeMs += result.timing?.encodeMs ?? 0;

          // Remove timing property and push flattened image with metadata
          const { timing, ...cropWithMetadata } = result;
          allCrops.push(cropWithMetadata);
        });

        if (useSharpWebp) {
          // Encode all images concurrently (Sharp runs on the libuv thread pool)
          const webps = await Promise.all(allCrops.map((img) => NodeUtils.encodeWebpAdvanced(img, config)));
          webps.forEach((webp, i) => { allCrops[i] = webp; });
        }

        /* Set output */
        RED.util.setMessageProperty(msg, outputPath, allCrops);

        /* Status and timing */
        const totalTime = performance.now() - t0;
        
        // Debug image display for first crop if enabled
        let debugFormat = null;
        const debugEnabled = config.debugEnabled === true || config.debugEnabled === 'true';
        if (debugEnabled && allCrops.length > 0) {
          try {
            let debugWidth = NodeUtils.resolveDimension(node, config.debugWidthType || 'num', config.debugWidth, msg) || 200;
            debugWidth = Math.max(1, parseInt(debugWidth));

            const debugResult = await NodeUtils.debugImageDisplay(
              allCrops[0],       // First crop is now directly the image object
              outputFormat,
              outputQuality,
              node,
              debugEnabled,
              debugWidth
            );

            if (debugResult) {
              debugFormat = `${debugResult.formatMessage} (${debugResult.size}B)`;
            }
          } catch (debugError) {
            node.warn(`Debug display error: ${debugError.message}`);
          }
        }

        NodeUtils.setSuccessStatusWithDebug(
          node, 
          allCrops.length, 
          totalTime, 
          { convertMs: totalConvertMs, taskMs: totalTaskMs, encodeMs: totalEncodeMs },
          debugFormat
        );

        NodeUtils.recordPerformanceMetrics(node, msg, {
          convertMs: totalConvertMs,
          encodeMs: totalEncodeMs,
          taskMs: totalTaskMs
        }, totalTime);

        send(msg);
        if (done) done();
        
      } catch (err) {
        NodeUtils.handleNodeErrorWithPassthrough(
          node, err, msg, send, done, 'cropBB processing',
          { originalPayload: [], outputPath, outputType: 'empty-array' }
        );
      }
    });
  }

  const round3 = (v) => Math.round(v * 1000) / 1000;

  /**
   * Parse a single detection object into standardized bbox format
   * Handles the format:
   * {
   *   "raw_boxes": [[x0,y0], [x1,y1], [x2,y2], [x3,y3]], // 4 corners, normalized 0-1
   *   "confidence": 0.97,
   *   "tag": "mountain"
   * }
   * The corners may describe an axis-aligned box or an oriented one (OBB), in
   * any order around the box. Without `raw_boxes` the box is taken from
   * `4points`, `xywhr`, `cwh` or `2points`, whichever the detection carries.
   */
  function parseSingleDetection(det, minConfidence, image, node, obbOrientation) {
    if (!det || typeof det !== 'object') return null;

    // Extract confidence
    const confidence = det.confidence || 1.0;
    if (confidence < minConfidence) return null;

    // Extract tag
    const label = det.tag || 'unknown';

    // Extract coordinates from 4-corner format
    let corners = OBB.readCorners(det.raw_boxes);
    if (!corners) {
      // No usable raw_boxes: derive them from another box format, on a copy
      // so the incoming detection is left as it came.
      const copy = { ...det };
      try { InfTx.ensureRawBoxes(copy); } catch (_) { /* reported below */ }
      corners = OBB.readCorners(copy.raw_boxes);
    }
    if (!corners) {
      node.warn(`Invalid raw_boxes format in detection: expected 4 corner points, got ${JSON.stringify(det.raw_boxes)}`);
      return null;
    }

    try {
      const imageWidth = image.width;
      const imageHeight = image.height;

      // Axis-aligned bounds of the box, normalized (0-1)
      const xs = corners.map(c => c[0]);
      const ys = corners.map(c => c[1]);
      const x1 = Math.min(...xs), x2 = Math.max(...xs);
      const y1 = Math.min(...ys), y2 = Math.max(...ys);

      // Coordinates are normalized (0-1), convert to pixels
      const x = Math.round(x1 * imageWidth);
      const y = Math.round(y1 * imageHeight);
      const width = Math.round((x2 - x1) * imageWidth);
      const height = Math.round((y2 - y1) * imageHeight);

      // Validate pixel coordinates
      if (width <= 0 || height <= 0) {
        node.warn(`Invalid dimensions: width=${width}, height=${height} for raw_boxes ${JSON.stringify(det.raw_boxes)}`);
        return null;
      }

      // Ensure coordinates are within image bounds
      const clippedX = Math.max(0, Math.min(x, imageWidth - 1));
      const clippedY = Math.max(0, Math.min(y, imageHeight - 1));
      const clippedWidth = Math.min(width, imageWidth - clippedX);
      const clippedHeight = Math.min(height, imageHeight - clippedY);

      const originalBbox = {
        x: clippedX,
        y: clippedY,
        width: clippedWidth,
        height: clippedHeight,
        normalized: { x1, y1, x2, y2 }
      };

      // The rectangle the corners describe, measured in pixels
      const rect = OBB.fitOrientedRect(corners, imageWidth, imageHeight, obbOrientation);

      if (rect.axisAligned) {
        return {
          rotated: false,
          x: clippedX,
          y: clippedY,
          width: clippedWidth,
          height: clippedHeight,
          label: String(label),
          confidence: Number(confidence),
          originalBbox
        };
      }

      /* Oriented box: the crop is the rotated rectangle itself, straightened */
      if (Math.round(rect.width) <= 0 || Math.round(rect.height) <= 0) {
        node.warn(`Invalid dimensions: width=${Math.round(rect.width)}, height=${Math.round(rect.height)} for raw_boxes ${JSON.stringify(det.raw_boxes)}`);
        return null;
      }
      if (x2 <= 0 || y2 <= 0 || x1 >= 1 || y1 >= 1) {
        node.warn(`Rotated box outside the image, skipped (coordinates must be normalized 0-1): raw_boxes ${JSON.stringify(det.raw_boxes)}`);
        return null;
      }
      // Nothing inside an image is longer than its diagonal: a bigger box
      // means the coordinates are not normalized 0-1.
      const diagonal = Math.hypot(imageWidth, imageHeight);
      if (rect.width > diagonal || rect.height > diagonal) {
        node.warn(`Rotated box larger than the image, skipped (coordinates must be normalized 0-1): raw_boxes ${JSON.stringify(det.raw_boxes)}`);
        return null;
      }

      // `bbox` keeps describing the axis-aligned bounds of the box; `obb` is
      // the rotated rectangle that was actually cut, in pixels of the source.
      originalBbox.obb = {
        cx: round3(rect.cx),
        cy: round3(rect.cy),
        width: round3(rect.width),
        height: round3(rect.height),
        angle: round3(rect.angle),
        corners: OBB.orientedRectCorners(rect).map(([px, py]) => [round3(px), round3(py)])
      };

      return {
        rotated: true,
        cx: rect.cx,
        cy: rect.cy,
        width: rect.width,
        height: rect.height,
        angle: rect.angle,
        label: String(label),
        confidence: Number(confidence),
        originalBbox
      };
    } catch (error) {
      node.warn(`Error parsing detection box: ${error.message}`);
      return null;
    }
  }

  RED.nodes.registerType("rp-cropBB", CropBBNode);
};
