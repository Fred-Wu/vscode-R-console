# Only run in a disposable --vanilla test session. The explicit reference
# reads below can evaluate bindings. Keep the marker tests in another session.
wave <- function(mode = c("real", "imaginary"), z = 1i) mode
mixed <- function(mode = c("alpha", 1i, "omega"), style = base::c("red", base::I("blue"))) NULL
generated <- as.function(list(format = c(json = "json", csv = "csv"), quote(format)))
wrapped <- function(what = c("on", "off")) NULL
formals(wrapped)$cols <- c("name", "role")
formals(wrapped)$data <- matrix(1:4, 2)
many <- as.function(c(setNames(rep(list(quote(c("yes", "no"))), 90L), paste0("option", 1:90)), list(quote(option1))))
showImpl <- methods::show
test <- sum
record <- structure(list(id = 1, fn = wave), class = c("child", "parent"))
pairs <- as.pairlist(c(list(measuredRate = 47L), setNames(as.list(1:1000), paste0("field", 1:1000))))
frame <- data.frame(id = 1:2, text = c("one", "two"))
tableData <- data.table::as.data.table(frame)
methods::setClass("Measure", contains = "numeric", slots = c(unit = "character"))
measure <- methods::new("Measure", 1:3, unit = "mm")
methods::setClass("Record", slots = c(label = "character", items = "list"))
instance <- methods::new("Record", label = "new", items = list(record))
Title <- S7::new_class("Title", properties = list(text = S7::class_character))
title <- Title(text = "example")
box <- new.env()
when <- as.POSIXlt(Sys.Date())
fit <- stats::lm(mpg ~ wt, datasets::mtcars)
fitSummary <- summary(fit)
groups <- split(datasets::iris, datasets::iris$Species)
callObj <- quote(f(x))
pair <- as.pairlist(list(a = 1, fn = wave))
attach(list(localKey = 23L), name = "reviewData")
.hidden <- "excluded"

# Exercise the installed subset of this fixed list in separate snapshots.
# Never load arbitrary user packages to discover what to test.
.packages_to_test <- intersect(c(
    "base", "stats", "graphics", "grDevices", "utils", "methods", "tools", "compiler",
    "grid", "splines", "parallel", "stats4", "data.table", "R6", "S7", "dplyr", "tibble",
    "rlang", "purrr", "polars", "boot", "class", "cluster", "codetools", "foreign",
    "KernSmooth", "lattice", "MASS", "Matrix", "mgcv", "nlme", "nnet", "rpart", "spatial",
    "survival", "stringi", "stringr", "glue", "cli", "tidyr", "tidyselect", "vctrs", "pillar",
    "httr", "httr2", "testthat", "fs", "scales", "future", "parallelly", "jsonlite", "digest",
    "rmarkdown", "magrittr", "yaml", "xml2", "lme4"
), .packages(all.available = TRUE))
writeLines(.packages_to_test, "packages.txt")

.load_aliases <- function(pkg) {
    rm(list = ls(.GlobalEnv), envir = .GlobalEnv)
    for (key in getNamespaceExports(pkg)) {
        item <- getExportedValue(pkg, key)
        if (is.function(item)) assign(paste0("alias_", key), item, .GlobalEnv)
    }
}

# Compare the data used for edits. Display formatting, implicit classes and
# preview text for non-functions are irrelevant to the completion adapter.
.compare_workspace <- function(path) {
    snapshot <- jsonlite::fromJSON(path, simplifyVector = FALSE)
    native <- snapshot$globalenv
    keys <- ls(.GlobalEnv)
    stopifnot(setequal(names(native), keys), identical(unlist(snapshot$search), search()[-1L]))
    # CI also runs this comparison on machines without the vscode-R library.
    reference <- if (requireNamespace("sess", quietly = TRUE)) sess:::get_workspace_data()$globalenv
    if (!is.null(reference)) stopifnot(setequal(names(reference), keys))
    strings <- function(x) {
        x <- unlist(x, use.names = FALSE)
        as.character(x[!is.na(x) & nzchar(x)])
    }
    parse_args <- function(text) {
        if (!startsWith(text, "function")) return(NULL)
        tryCatch(str2lang(paste0(text, "\nNULL")), error = function(e) NULL)
    }
    checked <- choices <- 0L
    for (key in keys) {
        obj <- .GlobalEnv[[key]]
        item <- native[[key]]
        prior <- reference[[key]]
        compare <- function(field, expected, actual) {
            if (!identical(expected, actual)) stop(key, " differs in ", field)
        }
        compare("type", typeof(obj), item$type)
        if (is.object(obj)) compare("class", strings(class(obj)), strings(item$class))
        if (typeof(obj) %in% c("list", "pairlist")) {
            # The snapshot reads stored names. For classed objects sess uses
            # .DollarNames(), which can dispatch to a different schema.
            stored <- head(attr(obj, "names", exact = TRUE), 1000L)
            compare("names", strings(stored), strings(item$names))
            if (!is.object(obj) && !is.null(prior))
                compare("sess names", strings(prior$names), strings(item$names))
        }
        if (isS4(obj)) {
            expected <- if (is.null(prior)) methods::slotNames(obj) else prior$slots
            compare("slots", strings(expected), strings(item$slots))
        }
        if (!is.function(obj)) next
        # str() supplies the former workspace display signature. Only require
        # choices the server can actually extract from that signature.
        text <- if (!is.null(prior)) prior$str else tryCatch(
            paste(capture.output(str(if (is.object(obj)) unclass(obj) else obj,
                max.level = 0L, give.attr = FALSE, vec.len = 1L)), collapse = "\n"),
            error = function(e) "")
        old <- parse_args(text)
        if (is.null(old)) next
        actual <- parse_args(item$str)
        if (is.null(actual)) stop(key, " lost its signature")
        compare("formal names", names(old[[2L]]), names(actual[[2L]]))
        checked <- checked + 1L
        for (arg in names(old[[2L]])) {
            expected <- languageserver:::extract_default_values(old[[2L]][[arg]])
            if (!length(expected)) next
            compare(paste("choices for", arg), expected,
                languageserver:::extract_default_values(actual[[2L]][[arg]]))
            choices <- choices + 1L
        }
    }
    cat("COMPARED", if (is.null(reference)) "R" else "sess", checked, choices, "\n")
}
