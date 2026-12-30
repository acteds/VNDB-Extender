/// -------------------------------------------------------------------------------
/// This class handles all VN asset-related tasks, such as covers and descriptions.
/// -------------------------------------------------------------------------------
class VnAssetsController {
	constructor() {
		this.http = new HttpController();
		this.storage = new StorageController();
		this.busy = false;
		this.retryQueue = [];
		this.retryCallback = [];
		this.kanaCache = {};
	}
	
	/// ------------------------------------------
	/// Downloads a vn's assets with the given ID.
	/// ------------------------------------------
    loadAssets(id, callback) {
        if (Object.prototype.hasOwnProperty.call(this.kanaCache, id)) {
            const info = this.kanaCache[id];
            const data = { id: id, callback: callback, sender: this, cached: false };
            setTimeout(() => {
                if (info) {
                    this.parseKanaInfo(info, data);
                    if (callback !== null && typeof(callback) !== "undefined")
                        callback(data);
                } else {
                    this.downloadPage(id, callback);
                }
            }, 0);
            return;
        }
        this.downloadPage(id, callback);
    }

    prefetch(ids, callback) {
        const uniqueIds = Array.from(new Set(ids.map((id) => String(id))));
        const chunks = [];
        for (let i = 0; i < uniqueIds.length; i += 100)
            chunks.push(uniqueIds.slice(i, i + 100));

        const fetchChunk = (chunk) => {
            if (chunk.length === 0)
                return Promise.resolve();
            const filters = chunk.length === 1
                ? ["id", "=", "v" + chunk[0]]
                : ["or"].concat(chunk.map((id) => ["id", "=", "v" + id]));
            return fetch("https://api.vndb.org/kana/vn", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    filters: filters,
                    fields: "id,title,alttitle,image.url,image.sexual,description,length,developers.name",
                    results: 100
                })
            }).then((response) => {
                if (!response.ok)
                    throw new Error("VNDB API " + response.status);
                return response.json();
            }).then((payload) => {
                const byId = {};
                (payload.results || []).forEach((item) => {
                    byId[String(item.id).replace(/^v/, "")] = item;
                });
                chunk.forEach((id) => {
                    this.kanaCache[id] = Object.prototype.hasOwnProperty.call(byId, id) ? byId[id] : null;
                });
            }).catch(() => {
                chunk.forEach((id) => { this.kanaCache[id] = null; });
            });
        };

        let chain = Promise.resolve();
        chunks.forEach((chunk) => {
            chain = chain.then(() => fetchChunk(chunk));
        });
        chain.then(() => {
            if (callback !== null && typeof(callback) !== "undefined")
                callback();
        });
    }

    parseKanaInfo(info, data) {
        const id = data.id;
        try {
            const coverURL = info.image && info.image.url ? info.image.url : "";
            data.sender.applyCoverURL(coverURL, id);
            data.nsfw = !!(info.image && info.image.sexual >= 1);
        } catch(ex) {
            data.sender.applyCoverURL("", id);
        }

        try {
            const description = info.description == null || info.description.length === 0
                ? "Description unavailable."
                : info.description;
            data.sender.applyDescription(description, id);
        } catch(ex) {
            data.sender.applyDescription("Description unavailable.", id);
        }

        try {
            const publisher = info.developers && info.developers.length > 0 && info.developers[0].name
                ? info.developers[0].name
                : "Developer unavailable.";
            data.sender.applyPublisher(publisher, id);
        } catch(ex) {
            data.sender.applyPublisher("Developer unavailable.", id);
        }

        try {
            data.sender.applyTlStatus("Translation status unavailable.", id);
        } catch(ex) {}

        try {
            let length = "Length unknown.";
            switch (info.length) {
                case 1: length = "Very Short"; break;
                case 2: length = "Short"; break;
                case 3: length = "Medium"; break;
                case 4: length = "Long"; break;
                case 5: length = "Very Long"; break;
            }
            data.sender.applyLength(length, id);
        } catch(ex) {
            data.sender.applyLength("Length unknown.", id);
        }
    }

	retry(id, callback) {
		this.retryQueue.push(id);
		this.retryCallback.push(callback);

		if(!this.busy) {
			this.runAssetLoader();
		}
	}

	/// -----------------------------------------------------------------------
	/// Loads in the VNDB page for each ID in the retry queue with an interval,
	/// this is to give the VNDB server some room to breathe.
	/// -----------------------------------------------------------------------
	runAssetLoader() {
		this.busy = true;

		let index = 0,
			attempts = {};

		let interval = setInterval(() => {
			let id = this.retryQueue[index];
			let callback = this.retryCallback[index];
			if(id != null) {
				if(attempts[id] == null) {
					attempts[id] = 0;
				} 
				
				// A VN page gets to retry max 4 times, else we'll say screw it.
				// Let's not bully the VNDB server more.
				if(attempts[id] < 4) {
					if (this.downloadPage(id, callback))
						attempts[id] = 5;//fuck off
					attempts[id]++;
				}

				index++;
			} else {
				this.busy = false;
				clearInterval(interval);
			}
		}, 2000);
	}
	
	/// --------------------------------------------------------------------------------------------------
	/// Issues a download request for the page for the vn with the given ID.
	/// Loading the page is better than using the API, because the data usage for just the HTML is minimal
	/// and there is no request limit for this method.
	/// --------------------------------------------------------------------------------------------------
    downloadPage(id, callback) {
        let data = {
            id: id,
            callback: callback,
            sender: this,
            cached: false
        };
        var AsyncMode = false;
        var QueryBase = "select * from (vn as v join ((select id as image, c_sexual_avg, c_sexual_stddev from images union all select null as image, 0 as c_sexual_avg, 0 as c_sexual_stddev) ) as img on img.image = v.image or img.image is null) where v.id = 'vVNID' LIMIT 1";
        // Try to get it from storage first, else retrieve it.
        this.storage.get("vnext-page-" + id, (page) => {
            if(page != null && typeof page === "string" && page.length > 0) {
                data.cached = true;
                let valid = false;
                try {
                    valid = this.parsePage(page, data);
                } catch(ex) {
                    this.applyUnavailable(id);
                }
                if (!valid)
                    this.storage.set("vnext-page-" + id, null);
                if (callback != null) callback(data);
            } else if (page != null && typeof(page.title) != "undefined") {
                data.cached = true;
                this.parseInfo(page, data).catch(() => {
                    this.applyUnavailable(id);
                }).then(() => {
                    if (callback != null) callback(data);
                });
                AsyncMode = true;
            } else {
                this.requestAssetPage(id, data, QueryBase);
            }
        }, (err) => {
            this.requestAssetPage(id, data, QueryBase);
        });
        return AsyncMode;
    }

    requestAssetPage(id, data, queryBase) {
        let fallback = () => {
            this.http.get("https://vndb.org/v" + id, this.onPageLoaded, data);
        };
        if (Query.Loaded && typeof Helper !== "undefined" && Helper) {
            Helper.Do(queryBase.replace("VNID", id)).then((x) => {
                this.onPageLoaded(x, data);
            }).catch(() => {
                Query.Loaded = false;
                Helper = null;
                fallback();
            });
        } else {
            fallback();
        }
    }

    isValidPage(page) {
        if (typeof(page) !== "string")
            return false;

        const ERROR_MESSAGES = [
            "503 Service Temporarily Unavailable",
            "429 Too Many Requests"
        ];
        for (let errorMessage of ERROR_MESSAGES) {
            if (page.indexOf(errorMessage) > -1)
                return false;
        }

        return page.indexOf("<h2>Description</h2>") > -1
            || page.indexOf("Item deleted") > -1
            || page.indexOf('property="og:image"') > -1
            || page.indexOf("property='og:image'") > -1;
    }

    onPageLoaded(page, data) {
        if (data.cached)
            return;

        VnAssetsController.Sleep(100)(data).then((data) => {
            const finish = () => {
                if (data.callback !== null && typeof(data.callback) !== "undefined")
                    data.callback(data);
            };

            if (Query.Loaded && typeof(page) !== "string") {
                const info = Array.isArray(page) ? page[0] : page;
                if (info) {
                    data.sender.parseInfo(info, data).then((x) => {
                        data.sender.storePage(data.id, x);
                        finish();
                    }).catch(() => {
                        data.sender.applyUnavailable(data.id);
                        data.sender.storage.set("vnext-page-" + data.id, null);
                        finish();
                    });
                } else {
                    data.sender.applyUnavailable(data.id);
                    data.sender.storage.set("vnext-page-" + data.id, null);
                    finish();
                }
                return;
            }

            let valid = false;
            try {
                valid = data.sender.parsePage(page, data);
            } catch(ex) {
                data.sender.applyUnavailable(data.id);
            }
            data.sender.storePage(data.id, valid ? page : null);
            finish();
        });
    }
	
	static Sleep(ms) {
  		return function(x) {
    		return new Promise(resolve => setTimeout(() => resolve(x), ms));
  		};
	}

	storePage(id, page) {
		this.storage.set("vnext-page-" + id, page);
	}
	/// -----------------------------------------------------------------------
	/// Called when a VN page in HTML form is successfully retrieved.
	/// These all have try catches around them because we're getting data from
	/// an unpredictable page, we have to make sure the whole algorithm doesn't
	/// break from one bug.
	/// -----------------------------------------------------------------------
    parsePage(page, data) {
        if (!this.isValidPage(page)) {
            this.applyUnavailable(data.id);
            return false;
        }

        // Cover image
        try {
            let coverURL = data.sender.getCoverURLFromPage(page);
            data.sender.applyCoverURL(coverURL, data.id);
            data.nsfw = page.indexOf("imghover--warning") > 0;
        } catch(ex) {
            data.sender.applyCoverURL("", data.id);
        }

        // Description
        try {
            let description = data.sender.getDescriptionFromPage(page);
            data.sender.applyDescription(description, data.id);
        } catch(ex) {
            data.sender.applyDescription("Description unavailable.", data.id);
        }

        // Publisher/developer
        try {
            let publisher = data.sender.getPublisherFromPage(page);
            data.sender.applyPublisher(publisher, data.id);
        } catch(ex) {
            data.sender.applyPublisher("Developer unavailable.", data.id);
        }

        // Translation status
        try {
            let tlStatus = data.sender.getTlStatusFromPage(page);
            data.sender.applyTlStatus(tlStatus, data.id);
        } catch(ex) {
            data.sender.applyTlStatus("Translation status unavailable.", data.id);
        }

        // Length
        try {
            let length = data.sender.getLengthFromPage(page);
            data.sender.applyLength(length, data.id);
        } catch(ex) {
            data.sender.applyLength("Length unknown.", data.id);
        }

        return true;
    }

	/// -----------------------------------------------------------------------
	/// Called when a VN page in HTML form is successfully retrieved.
	/// These all have try catches around them because we're getting data from
	/// an unpredictable page, we have to make sure the whole algorithm doesn't
	/// break from one bug.
	/// -----------------------------------------------------------------------
	async parseInfo(info, data) {
			if (typeof(info.releases) == "undefined")
				info.releases = await Helper.Do("select l.lang, rv.rtype as type, name, released, l.mtl from (releases_lang as l join (select * from releases_producers) as rp on l.id = rp.id join (select * from producers) as p on rp.pid = p.id join (select * from releases) as r on l.id = r.id join (select * from releases_vn) as rv on r.id = rv.id) where r.id in (select id from releases_vn where vid = 'v"+data.id+"')");

			// Cover image
			try {
				if (info.image.toString() === "0" || info.image == null)
					throw new Error("Image Not Available");
				//(cv,5804)
				//cv28231
				let coverID = info.image.toString();
				let folder = 'cv';
				if (coverID.startsWith("(") && coverID.endsWith(")")) {
					folder = coverID.substr(1).split(',')[0];
					coverID = coverID.split(',')[1];
					coverID = coverID.substr(0, coverID.length-1);
				} 
				let IsInvalidId = isNaN(parseInt(coverID));
				if (IsInvalidId){
					folder = "";
					while (isNaN(parseInt(coverID))) {
						folder += coverID.substr(0, 1);
						coverID = coverID.substr(1);
					}
				}
				let coverURL = "https://s2.vndb.org/"+folder+"/"+coverID.substr(-2)+"/"+coverID+".jpg";
				data.sender.applyCoverURL(coverURL, data.id);

				data.nsfw = info.c_sexual_avg >= 1;
			} catch(ex) {
				data.sender.applyCoverURL("", data.id);
			}
			
			// Description
			try {
				let description = info.desc;
				data.sender.applyDescription(description, data.id);
			} catch(ex) {
				data.sender.applyDescription("Description unavailable.", data.id);
			}
			
			// Length
			try {
				var length = "Unknown";
				switch (info.length) {
					case 1:
						length = "Very Short";
					break;
					case 2:
						length = "Short";
					break;
					case 3:
						length = "Medium";
					break;
					case 4:
						length = "Long";
					break;
					case 5:
						length = "Very Long";
					break;
				}
				data.sender.applyLength(length, data.id);
			} catch(ex) {
				data.sender.applyLength("Length unknown.", data.id);
			}
			
			// Publisher/developer
			try {

				data.sender.applyPublisher(info.releases[0].name, data.id);
			} catch(ex) {
				data.sender.applyPublisher("Developer unavailable.", data.id);
			}
			
			// Translation status
			try {
				var LANG = "en";

				//Priority Order: Released > Complete > Partial > Trial
				var BestPatch = null;
				for (var i = 0; i < info.releases.length; i++){
					if (info.releases[i].lang != LANG)
						continue;
					if (BestPatch == null){
						BestPatch = info.releases[i];
						continue;
					}

					var BestReleased = BestPatch.released != 99999999 && data.sender.IsReleased(BestPatch.released);
					var BestComplete = BestPatch.type == "complete";
					var BestPartial  = BestPatch.type == "partial";
					var BestTrial    = BestPatch.type == "trial";

					var Released = info.releases[i].released != 99999999 && data.sender.IsReleased(info.releases[i].released);
					var Complete = info.releases[i].type == "complete";
					var Partial  = info.releases[i].type == "partial";
					var Trial    = info.releases[i].type == "trial";

					if (Released && !BestReleased){
						BestPatch = info.releases[i];
						continue; 
					}
					if (Complete && !BestComplete){
						BestPatch = info.releases[i];
						continue; 
					}
					//To best precision we can check the release date here, but we just want know if has translation
					if (Partial && !BestPartial && !BestComplete){
						BestPatch = info.releases[i];
						continue; 
					}
				}
				var tlStatus = "";
				if (BestPatch == null) {
					tlStatus = "No Translation Available";
				} else {
					var Released = BestPatch.released != 99999999 && data.sender.IsReleased(BestPatch.released);
					var Complete = BestPatch.type == "complete";
					var Partial  = BestPatch.type == "partial";
					var Trial    = BestPatch.type == "trial";
					if (Complete) {
						//tlStatus = "Complete ";
					} else if (Partial){
						tlStatus = "Partial ";
					} else if (Trial) {
						tlStatus = "Trial ";
					}
					tlStatus += "Translation ";
					if (Released) {
						tlStatus += "Available.";
					} else {
						tlStatus += "Planned.";
					}
				}

				data.sender.applyTlStatus(tlStatus, data.id);
			} catch(ex) {
				data.sender.applyTlStatus("Translation status unavailable.", data.id);
			}

			return info;
	}
	

	IsReleased(str) {
		str = str.toString();
    	if(!/^(\d){8}$/.test(str)) 
			return "invalid date";
    	var y = str.substr(0,4),
    	    m = str.substr(4,2) - 1,
    	    d = str.substr(6,2);
    	var RelDate = new Date(y,m,d);
		var now = new Date();
  		now.setHours(0,0,0,0);
		return RelDate <= now;
	}
	
	/// ----------------------------------
	/// Extracts a VN image from its page.
	/// ----------------------------------
    getCoverURLFromPage(page) {
        let coverURL = "";
        let elementStart = page.indexOf('<div class="vnimg">');
        if (elementStart > -1) {
            let elementWithImage = page.substring(elementStart, page.length);
            if (elementWithImage.indexOf("No image uploaded yet") >= 0)
                return "";
            let srcStart = elementWithImage.indexOf('<img src="');
            let widthStart = srcStart > -1 ? elementWithImage.indexOf('" width', srcStart + 10) : -1;
            if (srcStart > -1 && widthStart > -1)
                coverURL = elementWithImage.substring(srcStart + 10, widthStart);
        }

        if (coverURL.length === 0) {
            let ogImage = page.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
            if (!ogImage)
                ogImage = page.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
            if (ogImage)
                coverURL = ogImage[1];
        }
        return coverURL;
    }
	
	/// ----------------------------------------
	/// Extracts a VN description from its page.
	/// ----------------------------------------
    getDescriptionFromPage(page) {
        let descriptionLabelIndex = page.indexOf('<td class="vndesc"');
        if (descriptionLabelIndex > -1) {
            let elementWithDesc = page.substring(descriptionLabelIndex, page.length);
            let pStart = elementWithDesc.indexOf("<p>");
            let pEnd = pStart > -1 ? elementWithDesc.indexOf("</p>", pStart + 3) : -1;
            if (pStart > -1 && pEnd > -1) {
                let description = elementWithDesc.substring(pStart + 3, pEnd);
                if (description == "-")
                    return "Description unavailable.";
                return description;
            }
        }

        let ogDescription = page.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i);
        if (!ogDescription)
            ogDescription = page.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:description["']/i);
        if (ogDescription)
            return this.decodeString(ogDescription[1]);
        return "Description unavailable.";
    }
	
	/// --------------------------------------
	/// Extracts a VN publisher from its page.
	/// --------------------------------------
	getPublisherFromPage(page) {
		let developerLabelIndex = page.indexOf("<td>Developer</td>");
		if(developerLabelIndex > -1) {
			let elementWithPub = page.substring(developerLabelIndex, page.length);
			return elementWithPub.substring(elementWithPub.indexOf("\">") + 2, elementWithPub.indexOf("</a>"));
		} else {
			return "Developer unknown.";
		}
	}
	
	/// --------------------------------------
	/// Extracts a VN TL status from its page.
	/// --------------------------------------
	getTlStatusFromPage(page) {
		// Check if there is a tab for English releases on the page
		let englishOccurrenceIndex = page.indexOf("</abbr>English");
		if(englishOccurrenceIndex > -1) {
			// Cut out the English releases portion, the end of it depends on if there are any other language labels below it
			let englishInformation = page.substring(englishOccurrenceIndex, page.length);
			if(englishInformation.indexOf("<tr class=\"lang\">") > -1) {
				englishInformation = englishInformation.substring(0, englishInformation.indexOf("<tr class=\"lang\">"));
			} else {
				englishInformation = englishInformation.substring(0, englishInformation.indexOf("</table>"));
			}
			
			// If we find a complete patch, it returns that immediately,
			// if we find a partial patch, this value will be overwritten
			let returnValue = "English translation planned";
			
			// Iterate through each row below the row that says English
			let nextRow = englishInformation.indexOf("<tr>");
			let timeout = 0;
			
			while(nextRow > -1) {
				timeout++;
				if(timeout > 100) {
					break;
				}
				
				let currentRow = englishInformation.substring(nextRow, englishInformation.length);
				currentRow = currentRow.substring(0, currentRow.indexOf("</tr>"));
				
				// Make sure we don't get stuck on empty 'rows'
				if(currentRow.length < 3) {
					break;
				}
				
				// Remove the current row from the whole thing
				englishInformation = englishInformation.replace(currentRow, "");
				
				// Has a complete entry that is already released
				if(currentRow.indexOf("title=\"complete\"") > -1 && currentRow.indexOf("class=\"future\"") < 0) {
					return "Has English translation";
				} 
				
				// Something English is released now
				else if(currentRow.indexOf("class=\"future\"") < 0) {
					// It's a partial patch
					if(currentRow.indexOf("title=\"partial\"") > -1 || currentRow.indexOf("title=\"trial\"") > -1) {
						returnValue = "Has partial English translation";
					}
				}
				
				// Fetch the next row
				nextRow = englishInformation.indexOf("<tr>");
			}
			
			return returnValue;
		} else {
			return "No English translation";
		}
	}
	
	/// -----------------------------------
	/// Extracts a VN length from its page.
	/// -----------------------------------
    getLengthFromPage(page) {
        let labelIndex = page.indexOf("<td>Length</td>");
        if (labelIndex < 0)
            return "Length unknown.";

        let elementWithLength = page.substring(labelIndex + 15, page.length);
        let valueStart = elementWithLength.indexOf("<td>");
        let valueEnd = valueStart > -1 ? elementWithLength.indexOf("</td>", valueStart + 4) : -1;
        if (valueStart < 0 || valueEnd < 0)
            return "Length unknown.";

        let length = elementWithLength.substring(valueStart + 4, valueEnd);
        if (length.indexOf("<") > -1 && length.indexOf(">") > -1)
            return "Length unknown.";
        return length;
    }
	
	/// -------------------------------------------------------
	/// Applies the cover URL to the correct entry on the page.
	/// -------------------------------------------------------
    applyUnavailable(id) {
        try { this.applyCoverURL("", id); } catch(ex) {}
        try { this.applyDescription("Description unavailable.", id); } catch(ex) {}
        try { this.applyPublisher("Developer unavailable.", id); } catch(ex) {}
        try { this.applyTlStatus("Translation status unavailable.", id); } catch(ex) {}
        try { this.applyLength("Length unknown.", id); } catch(ex) {}
    }

	applyCoverURL(url, id) {
		//document.getElementById("Vnext-" + id).style.backgroundImage = "url('" + url + "')";
		document.getElementById("Vnext-" + id).setAttribute("data-src", url);
	}
	
	/// ---------------------------------------------------------
	/// Applies the description to the correct entry on the page.
	/// ---------------------------------------------------------
	applyDescription(description, id) {
		
		if (description == null || description.trim().length == 0)
			description = "Description unavailable.";

		//Parse Query Method Description
		while(description.indexOf("\n") >= 0)
			description = description.replace("\n", "<br />");

		while (description.indexOf("[") >= 0) {
			var TagPos = description.indexOf("[");
			var Begin = description.substr(0, TagPos);
			var TagEndPos = description.indexOf("]", TagPos) + 1;
			var End = description.substr(TagEndPos);
			if (End.indexOf("]") == 0)
				End = End.substr(1);
			description = Begin + End;
		}


		let descriptionParts = description.indexOf("<br />") > -1 ? description.split("<br />") : description.split("<br>"),
			limit = descriptionParts.length > 5 ? 5 : descriptionParts.length;
		
		for(var i = 0; i < limit; i++) {
			if(descriptionParts[i] == null || descriptionParts[i].length < 1 || (descriptionParts[i].indexOf("<") > -1 && descriptionParts[i].indexOf(">") > -1)) {
				// Part contains HTML or is empty, skip it
			} else {
				let paragraph = document.createElement("P"),
					desc = document.createTextNode(descriptionParts[i]);
				
				paragraph.appendChild(desc);
				document.getElementById("Vnext-tooltip-" + id).getElementsByClassName("vnext-tooltip-description")[0].appendChild(paragraph);
			}
		}
		
		if(limit < descriptionParts.length) {
			let paragraph = document.createElement("P"),
					desc = document.createTextNode("[ Read more... ]");
				
				paragraph.appendChild(desc);
				document.getElementById("Vnext-tooltip-" + id).getElementsByClassName("vnext-tooltip-description")[0].appendChild(paragraph);
		}
	}
	
	/// -------------------------------------------------------
	/// Applies the publisher to the correct entry on the page.
	/// -------------------------------------------------------
	applyPublisher(publisher, id) {
		let paragraph = document.createElement("P");
		paragraph.className = "vnext-tooltip-publisher";
		paragraph.appendChild(document.createTextNode(publisher));
		document.getElementById("Vnext-tooltip-" + id).getElementsByClassName("vnext-tooltip-infobox")[0].appendChild(paragraph);
	}
	
	/// -------------------------------------------------------
	/// Applies the tl status to the correct entry on the page.
	/// -------------------------------------------------------
	applyTlStatus(tlStatus, id) {
		let paragraph = document.createElement("P");
		paragraph.className = "vnext-tooltip-tl-status";
		paragraph.appendChild(document.createTextNode(tlStatus));
		document.getElementById("Vnext-tooltip-" + id).getElementsByClassName("vnext-tooltip-infobox")[0].appendChild(paragraph);
	}
	
	/// ----------------------------------------------------
	/// Applies the length to the correct entry on the page.
	/// ----------------------------------------------------
	applyLength(length, id) {
		let paragraph = document.createElement("P");
		paragraph.appendChild(document.createTextNode(this.decodeString(length)));
		document.getElementById("Vnext-tooltip-" + id).getElementsByClassName("vnext-tooltip-length")[0].appendChild(paragraph);
	}
	
	/// -----------------------------------------------------------------------
	/// Removes any special characters from strings retrieved from a HTML page.
	/// -----------------------------------------------------------------------
	decodeString(value) {
		let tmp = document.createElement("textarea");
		tmp.innerHTML = value;
		return tmp.value;
	}
}
