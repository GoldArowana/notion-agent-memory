;; Row-major normalized float32 vectors and the trailing query are zero-padded to eight lanes.
;; The query starts at byte q, ends at end, and is followed by float64 scores.
;; Widening before multiplication preserves the exact product of two float32 values.
(module
  (import "host" "memory" (memory 1))
  (func $product (param $a i32) (param $b i32) (result v128)
    (f64x2.mul (f64x2.promote_low_f32x4 (v128.load64_zero (local.get $a)))
               (f64x2.promote_low_f32x4 (v128.load64_zero (local.get $b)))))
  (func (export "dots") (param $q i32) (param $end i32) (param $rows i32)
    (local $pos i32) (local $j i32) (local $out i32) (local $a v128) (local $b v128) (local $c v128) (local $d v128)
    (local.set $out (local.get $end))
    (loop $row
      (local.set $j (local.get $q))
      (local.set $a (v128.const f64x2 0 0))
      (local.set $b (v128.const f64x2 0 0))
      (local.set $c (v128.const f64x2 0 0))
      (local.set $d (v128.const f64x2 0 0))
      (loop $eight
        (local.set $a (f64x2.add (local.get $a) (call $product (local.get $pos) (local.get $j))))
        (local.set $b (f64x2.add (local.get $b) (call $product (i32.add (local.get $pos) (i32.const 8)) (i32.add (local.get $j) (i32.const 8)))))
        (local.set $c (f64x2.add (local.get $c) (call $product (i32.add (local.get $pos) (i32.const 16)) (i32.add (local.get $j) (i32.const 16)))))
        (local.set $d (f64x2.add (local.get $d) (call $product (i32.add (local.get $pos) (i32.const 24)) (i32.add (local.get $j) (i32.const 24)))))
        (local.set $pos (i32.add (local.get $pos) (i32.const 32)))
        (local.set $j (i32.add (local.get $j) (i32.const 32)))
        (br_if $eight (i32.lt_u (local.get $j) (local.get $end))))
      (local.set $a (f64x2.add (f64x2.add (local.get $a) (local.get $b))
                                (f64x2.add (local.get $c) (local.get $d))))
      (f64.store (local.get $out) (f64.add (f64x2.extract_lane 0 (local.get $a)) (f64x2.extract_lane 1 (local.get $a))))
      (local.set $out (i32.add (local.get $out) (i32.const 8)))
      (local.set $rows (i32.sub (local.get $rows) (i32.const 1)))
      (br_if $row (local.get $rows)))))
