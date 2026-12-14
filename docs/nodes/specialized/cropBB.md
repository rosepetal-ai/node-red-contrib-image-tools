---
title: "CropBB Node - Crop Detection Bounding Boxes"
description: "Extract one image crop per bounding box of an inference result in Node-RED, axis-aligned or oriented (OBB), filtered by a minimum confidence. Part of @rosepetal/node-red-contrib-image-tools."
head:
  - - meta
    - name: "keywords"
      content: "node-red, cropBB, bounding box, oriented bounding box, obb, object detection, crop, inference, confidence, opencv, rosepetal"
  - - meta
    - property: "og:title"
      content: "CropBB Node - @rosepetal/node-red-contrib-image-tools"
  - - meta
    - property: "og:description"
      content: "Extract one image crop per bounding box of an inference result in Node-RED, filtered by a minimum confidence."
---

# CropBB Node (Crop Bounding Boxes)

## Purpose & Use Cases

The `cropBB` node cuts one crop out of an image for every box of an object detection result whose confidence reaches a minimum. Each crop keeps the tag, the confidence and the position of its box, so the crops can go straight to a classifier or be saved one by one.

The boxes can be axis-aligned or oriented (OBB), as the oriented-box models of the inferencer nodes return them. A rotated box is straightened: its crop is an upright rectangle (angle 0) that holds the box and nothing around it.

**Real-World Applications:**
- **Two-Stage Inspection**: Detect parts or defects, then classify each crop with a second model
- **Quality Control Systems**: Save the defective areas found by an inspection model
- **Rotated Parts**: Straighten the parts an oriented-box model finds at any angle before reading or classifying them
- **Dataset Building**: Collect crops of detected objects for training

## Input/Output Specification

### Inputs
Only `msg` properties are read and written: the editor also offers `flow` and `global`, but the node reads the typed text as a `msg` path.

- **Input from** (`msg.image` by default): a raw image object. An array is accepted, but only its first image is cropped. Encoded `Buffer`s are rejected (`cropBB requires raw images with width/height metadata`)
- **Bounding Boxes** (`msg.default` by default): the array of detections
- **Min Confidence**: detections below it are skipped

### Detection Data Format
```javascript
[
  {
    "raw_boxes": [[x1,y1], [x2,y1], [x2,y2], [x1,y2]], // normalized 0-1, axis-aligned
    "confidence": 0.97,
    "tag": "person"
  },
  {
    "raw_boxes": [[0.52,0.31], [0.61,0.22], [0.47,0.08], [0.38,0.17]], // normalized 0-1, rotated (OBB)
    "confidence": 0.91,
    "tag": "label"
  },
  // ... more detections
]
```

- `raw_boxes` is the four corners of the box, normalized 0-1, as `[x, y]` pairs or `{x, y}` objects. The box can be axis-aligned or rotated and the corners can start anywhere, as long as they go around the box. Anything else is skipped with the warning `Invalid raw_boxes format in detection: ...`
- A detection without `raw_boxes` is read from `4points`, `xywhr`, `cwh` or `2points`, in that order. For a rotated box prefer the corners: the `r` of `xywhr` and `cwh` is measured in normalized coordinates, which are only square on a square image
- `confidence` is optional; a detection without it (or with 0) counts as 1.0
- `tag` is optional; without it the crop is tagged `unknown`

### Outputs
One output. **Output to** (`msg.payload` by default) receives an array with one crop per kept detection, in the order of the detections:

```javascript
[
  {
    data: Buffer, width: 200, height: 300, channels: 3, colorSpace: "RGB", dtype: "uint8",
    tag: "person",          // tag of the detection
    confidence: 0.97,       // confidence of the detection
    bbox: {                 // the crop in pixels of the source image (here 1000 × 1000)
      x: 150, y: 100, width: 200, height: 300,
      normalized: { x1: 0.15, y1: 0.1, x2: 0.35, y2: 0.4 }
    }
  },
  // ... more crops
]
```

The crop of a rotated box has the size of the box itself, and its `bbox` gains `obb`, the rectangle that was cut:

```javascript
{
  data: Buffer, width: 127, height: 198, channels: 3, colorSpace: "RGB", dtype: "uint8",
  tag: "label",
  confidence: 0.91,
  bbox: {                 // axis-aligned bounds of the rotated box, clipped to the image (here 1000 × 1000)
    x: 380, y: 80, width: 230, height: 230,
    normalized: { x1: 0.38, y1: 0.08, x2: 0.61, y2: 0.31 },
    obb: {                // the rectangle that was cut, in pixels of the source image
      cx: 495, cy: 195,                  // centre
      width: 127.279, height: 197.99,    // size, before rounding to the crop
      angle: -45,                        // degrees, clockwise: the rotation the crop removed
      corners: [[380, 170], [470, 80], [610, 220], [520, 310]]
                                         // where the crop's top-left, top-right, bottom-right
                                         // and bottom-left corners are in the source image
    }
  }
}
```

`bbox.obb` is only present on the crops of rotated boxes. `msg.performance.rpimage.<key>` receives `{ conversion, task, total }` in milliseconds.

## Configuration Options

| Property | Default | Meaning |
|----------|---------|---------|
| Name | empty | Label of the node; also the key of its timings in `msg.performance.rpimage` |
| Input from | `msg.image` | The source image |
| Bounding Boxes | `msg.default` | The detections |
| Output to | `msg.payload` | Where the array of crops is written |
| Output Format | Raw (fastest) | Keep **Raw**: see the note below |
| Quality, PNG Optimize, WebP options | `90`, off, off | Encoding options of the output formats |
| Debug / Debug Width | off / `200` | **Show processed image**: a preview of the first crop under the node in the editor |
| Min Confidence | `0.5` | 0.0 to 1.0: a number, or read from `msg`, `flow` or `global`. A value of 0 is read as 0.5 |
| Rotated Boxes | Straighten (smallest rotation) | Which way up the crop of a rotated box comes out: see below |

**Output Format**: with JPEG, PNG or WebP the current version does not return usable crops (the encoded data is not kept as a `Buffer` next to the tag, and with the WebP options the tag, confidence and bbox are lost). Use Raw and encode the crops later, for example with [image-out](../io/image-out.md).

### Rotated Boxes
The corners of an oriented box do not say which side is up: YOLO starts from an arbitrary corner and its angle is only defined modulo 180°. **Rotated Boxes** chooses the orientation of the crop:

| Option | The crop |
|--------|----------|
| **Straighten (smallest rotation)** | The box turned by at most 45°, so the object looks as it does in the image. A long box comes out landscape below 45° and portrait above |
| **Long side horizontal** | Always landscape, turning at most 90°. Useful when the next node expects every crop the same way round, for example a text recognizer. Axis-aligned portrait boxes are turned too |
| **Follow corner order** | The edge from the first corner to the second lies on the horizontal, pointing right, whatever rotation that takes. Useful when the corners carry a direction, such as text boxes listed from their top-left corner |

A box counts as axis-aligned when its tilt moves its far end by less than half a pixel.

### Coordinate Handling
- Normalized coordinates are multiplied by the width and height of the image, so a rotated box is measured in pixels and keeps its shape on images that are not square
- Axis-aligned boxes are rounded to whole pixels and clipped to the image; a box with no width or height is skipped with a warning
- Rotated boxes are resampled once (bilinear) to the rounded size of the box. They are not clipped: the part of a box that falls outside the image is black. A box entirely outside the image, or longer than the diagonal of the image, is skipped with a warning

## Status and Errors

- **Success**: green dot `OK: <n> img in <t> ms (conv <c> ms | task <k> ms)`, where `<n>` is the number of crops; with Debug on, the preview format and size follow
- **No box kept**: the warning `No valid bounding boxes found with confidence >= <min>`, an empty array at Output to, and the message is sent
- **Failure**: `msg.error` is set, an empty array is written to Output to, a warning is logged, the status shows a red ring `Error: <first 30 characters>` and the message is still sent. Messages include `No image data found at image`, `No bounding box data found at default` and `Invalid bounding box data structure. Expected array at default`

## Performance Notes

- The crops are cut in parallel by the native OpenCV addon, on the libuv thread pool
- An axis-aligned crop is a copy of a region of the image; a rotated crop is one affine warp of that region

## Real-World Examples

### Two-Stage Inspection
```
[Camera] → [Detection model] → [CropBB: Min Confidence 0.7] → [Split] → [Classifier] → [Join]
```
Classify every detected part with a second model; `tag` and `bbox` stay on each crop.

### Straighten Rotated Parts
```
[Camera] → [Oriented-box model] → [CropBB: Rotated Boxes = Long side horizontal] → [Split] → [OCR]
```
Every label found at any angle arrives at the reader as an upright, landscape image.

### Save the Defects
```
[Product Image] → [Defect detector] → [CropBB] → [Function: build { bitmap, outputDir, filename } items] → [Image-Out: Multiple images]
```
Save each defect crop with its tag in the file name.

## Common Issues & Troubleshooting

### No Crops Generated
- **Issue**: Empty array and the warning `No valid bounding boxes found ...`
- **Causes**: Min Confidence too high, or boxes that are not four normalized corners
- **Solution**: Lower Min Confidence, or pass the detections with `raw_boxes` (or `4points`, `xywhr`, `cwh`, `2points`) as the inferencer nodes return them

### Rotated Crops Come Out Sideways
- **Issue**: The crops of an oriented-box model are upright rectangles, but some are portrait and some landscape, or upside down
- **Cause**: An oriented box has no top; the default turns each box as little as possible
- **Solution**: Set **Rotated Boxes** to **Long side horizontal** to get them all the same way round. A box can still come out turned 180°, which the box alone cannot tell

### `native function "cropRotated" is not available`
- **Issue**: Rotated boxes fail with this error while axis-aligned boxes work
- **Cause**: The native addon was built from a version without rotated crops
- **Solution**: Update the package, or rebuild the addon (`cd rosepetal-image-engine && npm run rebuild`)

### Wrong Paths
- **Issue**: `No image data found at ...` or `No bounding box data found at ...`
- **Solution**: Set **Input from** and **Bounding Boxes** to the `msg` properties that hold the image and the detections (defaults `msg.image` and `msg.default`)

### Encoded Image Rejected
- **Issue**: `cropBB requires raw images with width/height metadata`
- **Solution**: Decode the image first, for example with [image-in](../io/image-in.md), or keep Raw output in the node before

### Coordinate Issues
- **Issue**: Crops appear in wrong locations or are empty
- **Cause**: The detection uses pixel coordinates (a rotated box in pixels is skipped with `Rotated box outside the image ...` or `Rotated box larger than the image ...`)
- **Solution**: Divide the coordinates by the image width and height
