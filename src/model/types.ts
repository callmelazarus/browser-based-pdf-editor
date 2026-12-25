export type Rotation = 0 | 90 | 180 | 270
export interface Point { x: number; y: number }
/** x,y is the lower-left corner in PDF user space. */
export interface Rect { x: number; y: number; width: number; height: number }
/** Components in 0..1. */
export interface Rgb { r: number; g: number; b: number }

interface Base {
  id: string
  /** zero-based page index */
  page: number
  /** the page's /Rotate when the annotation was created; keeps text upright on screen */
  pageRotation: Rotation
  color: Rgb
  opacity: number
}

export interface HighlightAnnotation extends Base { type: 'highlight'; rect: Rect }
/** `fill` is the interior colour; absent or null means no fill. */
export interface RectangleAnnotation extends Base { type: 'rectangle'; rect: Rect; strokeWidth: number; fill?: Rgb | null }
export interface EllipseAnnotation extends Base { type: 'ellipse'; rect: Rect; strokeWidth: number; fill?: Rgb | null }
/** A box that blacks out (or whites out) what is under it on export. Never read back from a file. */
export interface RedactAnnotation extends Base { type: 'redact'; rect: Rect }
export interface LineAnnotation extends Base { type: 'line' | 'arrow'; from: Point; to: Point; strokeWidth: number }
export interface PenAnnotation extends Base { type: 'pen'; points: Point[]; strokeWidth: number }
export interface TextAnnotation extends Base { type: 'text'; rect: Rect; text: string; fontSize: number }

export type Annotation =
  | HighlightAnnotation
  | RectangleAnnotation
  | EllipseAnnotation
  | LineAnnotation
  | PenAnnotation
  | TextAnnotation
  | RedactAnnotation

/**
 * A picture of a page with its redaction boxes painted in. `view` is the page's visible area
 * [x0, y0, x1, y1] in user space. The picture is drawn unrotated, in user space, over `view`: the
 * page's /Rotate is not applied to it (the viewer applies it, as for the original content).
 */
export interface PageImage { png: Uint8Array; view: [number, number, number, number] }

/** Annotations that are written to the PDF as annotation objects. */
export type DrawnAnnotation = Exclude<Annotation, RedactAnnotation>
export type AnnotationType = Annotation['type']
export type RectAnnotation = Extract<Annotation, { rect: Rect }>

export function isRectAnnotation(a: Annotation): a is RectAnnotation {
  return 'rect' in a
}
