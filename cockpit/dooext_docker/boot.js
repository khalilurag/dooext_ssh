/*
 * Loads Cockpit's client library.
 *
 * Newer Cockpit serves it as /cockpit/cockpit.js, older releases only have
 * /cockpit/base1/cockpit.js. This is a plain external script (no inline code,
 * so the default Content Security Policy stays happy) that writes whichever
 * tag actually exists and stops at the first one that defines window.cockpit.
 */
(function () {
    "use strict";
    var paths = ["../cockpit.js", "../base1/cockpit.js"];
    for (var i = 0; i < paths.length; i++) {
        document.write('<script src="' + paths[i] + '"><' + "/script>");
        if (window.cockpit) {
            return;
        }
    }
}());
