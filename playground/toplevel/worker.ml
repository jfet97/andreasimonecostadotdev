(* The reference js_of_ocaml-toplevel worker: it installs the onmessage handler
   that parses, type-checks and evaluates OCaml phrases inside this Web Worker. *)
let () = Js_of_ocaml_toplevel_worker.start ()
